import os
import qrcode
from qrcode.image.svg import SvgPathImage

# ============================================================================
# BULK QR CODE VECTOR GENERATOR FOR 50x25mm LASER-ENGRAVED ALUMINUM TAGS
# Generates 100 crisp SVG files ready for LightBurn / CorelDraw / EZCad
# ============================================================================

BASE_PWA_URL = "https://tables.yourdomain.co.ke/t"
OUTPUT_DIR = "output_svgs"
TOTAL_TABLES = 100

def generate_qr_vectors():
    os.makedirs(OUTPUT_DIR, exist_ok=True)
    for table_num in range(1, TOTAL_TABLES + 1):
        target_url = f"{BASE_PWA_URL}/{table_num}"
        qr = qrcode.QRCode(
            version=1,
            error_correction=qrcode.constants.ERROR_CORRECT_M,
            box_size=10,
            border=2,
        )
        qr.add_data(target_url)
        qr.make(fit=True)

        img = qr.make_image(image_factory=SvgPathImage)
        filename = os.path.join(OUTPUT_DIR, f"table_{table_num:03d}.svg")
        img.save(filename)

    print(f"✅ Successfully generated {TOTAL_TABLES} SVG vector QR codes in ./{OUTPUT_DIR}/")

if __name__ == "__main__":
    generate_qr_vectors()
