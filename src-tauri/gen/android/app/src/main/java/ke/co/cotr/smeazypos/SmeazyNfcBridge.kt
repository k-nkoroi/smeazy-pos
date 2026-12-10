package ke.co.cotr.smeazypos

import android.app.Activity
import android.nfc.NfcAdapter
import android.nfc.Tag
import android.nfc.tech.NfcA
import android.os.Bundle
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException

/**
 * Native Android ISO 14443-3A (NfcA) NTAG 213 / 215 / 216 Reader & Writer Bridge for SMEazy POS.
 *
 * Exposed to the Tauri WebView as `window.SmeazyAndroidNfc`.
 * Uses `NfcAdapter.enableReaderMode` with `FLAG_READER_NFC_A | FLAG_READER_SKIP_NDEF_CHECK`
 * so tapping an NTAG 21x member card communicates directly with SMEazy POS without triggering
 * Android's system URL dispatcher.
 */
class SmeazyNfcBridge(
  private val activity: Activity,
  private val webView: WebView,
) {
  private enum class Mode { IDLE, READ, WRITE }

  private val nfcAdapter: NfcAdapter? = NfcAdapter.getDefaultAdapter(activity)

  @Volatile private var mode: Mode = Mode.IDLE
  @Volatile private var activeRequestId: String? = null
  @Volatile private var pendingWritePlanJson: String? = null

  private val readerCallback = NfcAdapter.ReaderCallback { tag ->
    when (mode) {
      Mode.READ -> handleTagRead(tag)
      Mode.WRITE -> handleTagWrite(tag)
      Mode.IDLE -> Unit
    }
  }

  @JavascriptInterface
  fun getCapabilitiesJson(): String {
    val obj = JSONObject()
    if (nfcAdapter == null) {
      obj.put("supported", false)
      obj.put("enabled", false)
      obj.put("reason", "This Android device does not have NFC hardware")
    } else if (!nfcAdapter.isEnabled) {
      obj.put("supported", true)
      obj.put("enabled", false)
      obj.put("reason", "NFC is disabled in Android Settings")
    } else {
      obj.put("supported", true)
      obj.put("enabled", true)
    }
    return obj.toString()
  }

  @JavascriptInterface
  fun startRead(requestId: String) {
    activeRequestId = requestId
    pendingWritePlanJson = null
    mode = Mode.READ
    enableReaderMode()
  }

  @JavascriptInterface
  fun startWrite(requestId: String, writePlanJson: String) {
    activeRequestId = requestId
    pendingWritePlanJson = writePlanJson
    mode = Mode.WRITE
    enableReaderMode()
  }

  @JavascriptInterface
  fun cancel() {
    mode = Mode.IDLE
    activeRequestId = null
    pendingWritePlanJson = null
    disableReaderMode()
  }

  fun onActivityPause() {
    disableReaderMode()
  }

  fun onActivityResume() {
    if (mode != Mode.IDLE) {
      enableReaderMode()
    }
  }

  private fun enableReaderMode() {
    val adapter = nfcAdapter ?: return
    activity.runOnUiThread {
      try {
        val flags =
          NfcAdapter.FLAG_READER_NFC_A or
            NfcAdapter.FLAG_READER_SKIP_NDEF_CHECK or
            NfcAdapter.FLAG_READER_NO_PLATFORM_SOUNDS
        val extras = Bundle().apply {
          putInt(NfcAdapter.EXTRA_READER_PRESENCE_CHECK_DELAY, 250)
        }
        adapter.enableReaderMode(activity, readerCallback, flags, extras)
      } catch (_: Throwable) {
        // Ignore if activity is finishing
      }
    }
  }

  private fun disableReaderMode() {
    val adapter = nfcAdapter ?: return
    activity.runOnUiThread {
      try {
        adapter.disableReaderMode(activity)
      } catch (_: Throwable) {
        // Ignore if activity is already paused/destroyed
      }
    }
  }

  private fun emitEvent(eventName: String, detail: JSONObject) {
    val payload = detail.toString()
    activity.runOnUiThread {
      webView.evaluateJavascript(
        "window.dispatchEvent(new CustomEvent('$eventName', { detail: $payload }));",
        null,
      )
    }
  }

  private fun handleTagRead(tag: Tag) {
    val reqId = activeRequestId ?: return
    val result = JSONObject().put("requestId", reqId)
    val nfcA = NfcA.get(tag)
    if (nfcA == null) {
      mode = Mode.IDLE
      disableReaderMode()
      emitEvent("smeazy-nfc-read", result.put("ok", false).put("error", "Card is not ISO 14443-3A (NTAG 21x required)"))
      return
    }

    try {
      nfcA.connect()
      nfcA.timeout = 2000

      val uidHex = bytesToHex(tag.id)
      val chipType = detectChipType(nfcA)
      val counter = readHardwareCounter(nfcA)
      val sigHex = readOriginalitySignature(nfcA)
      val memory = readUserMemory(nfcA, chipType)
      val ndefUri = decodeNdefUriFromType2(memory)

      result.put("ok", true)
      result.put("uid", uidHex)
      if (chipType != null) result.put("chipType", chipType)
      if (counter != null) result.put("hardwareCounter", counter)
      if (sigHex != null) result.put("originalitySigHex", sigHex)
      result.put("ndefUri", ndefUri ?: JSONObject.NULL)

      mode = Mode.IDLE
      activeRequestId = null
      disableReaderMode()
      emitEvent("smeazy-nfc-read", result)
    } catch (e: Exception) {
      mode = Mode.IDLE
      activeRequestId = null
      disableReaderMode()
      emitEvent(
        "smeazy-nfc-read",
        result.put("ok", false).put("error", e.message ?: "Failed reading NTAG 21x card"),
      )
    } finally {
      try {
        nfcA.close()
      } catch (_: IOException) {
      }
    }
  }

  private fun handleTagWrite(tag: Tag) {
    val reqId = activeRequestId ?: return
    val planRaw = pendingWritePlanJson ?: return
    val result = JSONObject().put("requestId", reqId)
    val nfcA = NfcA.get(tag)
    if (nfcA == null) {
      mode = Mode.IDLE
      disableReaderMode()
      emitEvent("smeazy-nfc-write", result.put("ok", false).put("error", "Card is not ISO 14443-3A (NTAG 21x required)"))
      return
    }

    try {
      val plan = JSONObject(planRaw)
      val expectedUid = plan.optString("expectedUid", "").uppercase()
      val existingPwdHex = plan.optString("existingPwdHex", "")

      nfcA.connect()
      nfcA.timeout = 3000

      val uidHex = bytesToHex(tag.id)
      if (expectedUid.isNotEmpty() && uidHex != expectedUid) {
        throw IllegalStateException("Tapped card UID ($uidHex) does not match provisioned UID ($expectedUid)")
      }

      val detectedChip = detectChipType(nfcA) ?: plan.optString("chipType", "NTAG215")
      val sigHex = readOriginalitySignature(nfcA)

      // Authenticate first if re-provisioning an already password-protected card
      if (existingPwdHex.length == 8) {
        try {
          val pwdBytes = hexToBytes(existingPwdHex)
          nfcA.transceive(byteArrayOf(0x1B.toByte(), pwdBytes[0], pwdBytes[1], pwdBytes[2], pwdBytes[3]))
        } catch (_: Exception) {
          // Card may still be factory-blank (no PWD set yet); continue with write
        }
      }

      // 1. Write user NDEF TLV pages (starting at page 0x04)
      writePageList(nfcA, plan.getJSONArray("userPages"))

      // 2. Write config pages (PWD -> PACK -> ACCESS -> CFG0 with MIRROR & AUTH0)
      writePageList(nfcA, plan.getJSONArray("configPages"))

      // 3. Verify readback of NDEF URI + live hardware counter
      val verifyMem = readUserMemory(nfcA, detectedChip)
      val verifiedUri = decodeNdefUriFromType2(verifyMem)
      val counter = readHardwareCounter(nfcA)

      result.put("ok", true)
      result.put("uid", uidHex)
      result.put("chipType", detectedChip)
      if (counter != null) result.put("hardwareCounter", counter)
      if (sigHex != null) result.put("originalitySigHex", sigHex)
      result.put("verifiedUri", verifiedUri ?: JSONObject.NULL)
      result.put("message", "NTAG 21x ($detectedChip) provisioned & write-protected successfully")

      mode = Mode.IDLE
      activeRequestId = null
      pendingWritePlanJson = null
      disableReaderMode()
      emitEvent("smeazy-nfc-write", result)
    } catch (e: Exception) {
      mode = Mode.IDLE
      activeRequestId = null
      pendingWritePlanJson = null
      disableReaderMode()
      emitEvent(
        "smeazy-nfc-write",
        result.put("ok", false).put("error", e.message ?: "Failed writing NTAG 21x card"),
      )
    } finally {
      try {
        nfcA.close()
      } catch (_: IOException) {
      }
    }
  }

  private fun writePageList(nfcA: NfcA, pages: JSONArray) {
    for (i in 0 until pages.length()) {
      val entry = pages.getJSONObject(i)
      val page = entry.getInt("page") and 0xFF
      val data = hexToBytes(entry.getString("dataHex"))
      if (data.size != 4) {
        throw IllegalArgumentException("Page $page write requires exactly 4 bytes")
      }
      val cmd = byteArrayOf(0xA2.toByte(), page.toByte(), data[0], data[1], data[2], data[3])
      val resp = nfcA.transceive(cmd)
      // NTAG 21x ACK is 0x0A (4-bit ACK returned by NfcA as single byte 0x0A or empty on some stacks)
      if (resp.isNotEmpty() && (resp[0].toInt() and 0x0F) != 0x0A) {
        throw IOException("NTAG 21x NACK writing page 0x${page.toString(16)}")
      }
    }
  }

  private fun detectChipType(nfcA: NfcA): String? {
    return try {
      val v = nfcA.transceive(byteArrayOf(0x60.toByte())) // GET_VERSION
      if (v.size >= 7 && v[1].toInt() == 0x04 && v[2].toInt() == 0x04) {
        when (v[6].toInt() and 0xFF) {
          0x0F -> "NTAG213"
          0x11 -> "NTAG215"
          0x13 -> "NTAG216"
          else -> null
        }
      } else {
        null
      }
    } catch (_: Exception) {
      null
    }
  }

  private fun readHardwareCounter(nfcA: NfcA): Int? {
    return try {
      val resp = nfcA.transceive(byteArrayOf(0x39.toByte(), 0x02.toByte())) // READ_CNT
      if (resp.size >= 3) {
        // 24-bit little-endian unsigned integer per NXP NTAG21x datasheet
        (resp[0].toInt() and 0xFF) or
          ((resp[1].toInt() and 0xFF) shl 8) or
          ((resp[2].toInt() and 0xFF) shl 16)
      } else {
        null
      }
    } catch (_: Exception) {
      null
    }
  }

  private fun readOriginalitySignature(nfcA: NfcA): String? {
    return try {
      val resp = nfcA.transceive(byteArrayOf(0x3C.toByte(), 0x00.toByte())) // READ_SIG
      if (resp.size == 32) bytesToHex(resp) else null
    } catch (_: Exception) {
      null
    }
  }

  private fun readUserMemory(nfcA: NfcA, chipType: String?): ByteArray {
    // Read first 36 user pages (144 bytes — covers full NTAG213 and all SMEazy NDEF URIs on 215/216)
    val lastPage = when (chipType) {
      "NTAG213" -> 0x27
      "NTAG215", "NTAG216" -> 0x2F
      else -> 0x27
    }
    return try {
      // FAST_READ (0x3A <startPage> <endPage>)
      nfcA.transceive(byteArrayOf(0x3A.toByte(), 0x04.toByte(), lastPage.toByte()))
    } catch (_: Exception) {
      // Fallback: 4-page READ (0x30 <page>) chunks
      val out = ArrayList<Byte>()
      var p = 0x04
      while (p <= lastPage) {
        val chunk = nfcA.transceive(byteArrayOf(0x30.toByte(), p.toByte()))
        for (b in chunk) out.add(b)
        p += 4
      }
      out.toByteArray()
    }
  }

  private fun decodeNdefUriFromType2(memory: ByteArray): String? {
    var idx = 0
    while (idx < memory.size) {
      val tlvType = memory[idx++].toInt() and 0xFF
      if (tlvType == 0x00) continue
      if (tlvType == 0xFE) break
      if (idx >= memory.size) break

      var len = memory[idx++].toInt() and 0xFF
      if (len == 0xFF) {
        if (idx + 1 >= memory.size) break
        len = ((memory[idx].toInt() and 0xFF) shl 8) or (memory[idx + 1].toInt() and 0xFF)
        idx += 2
      }
      if (tlvType == 0x03) {
        val end = minOf(idx + len, memory.size)
        if (end - idx < 5) return null
        val header = memory[idx].toInt() and 0xFF
        val sr = (header and 0x10) != 0
        val il = (header and 0x08) != 0
        val typeLen = memory[idx + 1].toInt() and 0xFF
        var pos = idx + 2
        val payloadLen = if (sr) {
          memory[pos++].toInt() and 0xFF
        } else {
          if (pos + 3 >= end) return null
          val v = ((memory[pos].toInt() and 0xFF) shl 24) or
            ((memory[pos + 1].toInt() and 0xFF) shl 16) or
            ((memory[pos + 2].toInt() and 0xFF) shl 8) or
            (memory[pos + 3].toInt() and 0xFF)
          pos += 4
          v
        }
        val idLen = if (il) (memory[pos++].toInt() and 0xFF) else 0
        if (typeLen == 1 && pos < end && (memory[pos].toInt() and 0xFF) == 0x55) {
          pos += typeLen + idLen
          if (pos >= end) return null
          val prefixCode = memory[pos].toInt() and 0xFF
          val bodyStart = pos + 1
          val bodyEnd = minOf(pos + payloadLen, end)
          val prefix = when (prefixCode) {
            0x01 -> "http://www."
            0x02 -> "https://www."
            0x03 -> "http://"
            0x04 -> "https://"
            else -> ""
          }
          return prefix + String(memory, bodyStart, maxOf(0, bodyEnd - bodyStart), Charsets.UTF_8)
        }
        return null
      }
      idx += len
    }
    return null
  }

  private fun bytesToHex(bytes: ByteArray): String {
    val sb = StringBuilder(bytes.size * 2)
    for (b in bytes) {
      sb.append(String.format("%02X", b.toInt() and 0xFF))
    }
    return sb.toString()
  }

  private fun hexToBytes(hex: String): ByteArray {
    val clean = hex.trim()
    val out = ByteArray(clean.length / 2)
    for (i in out.indices) {
      out[i] = clean.substring(i * 2, i * 2 + 2).toInt(16).toByte()
    }
    return out
  }
}
