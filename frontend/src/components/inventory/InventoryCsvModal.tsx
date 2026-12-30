import { useRef, useState } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  ChefHat,
  Download,
  FileSpreadsheet,
  Package,
  Soup,
  Upload,
  X,
} from 'lucide-react'
import toast from 'react-hot-toast'
import clsx from 'clsx'
import { apiErrorMessage, inventoryApi } from '../../lib/api'
import {
  CSV_FILE_ACCEPT,
  readAndValidateCsvFile,
  saveBlob,
  saveTextFile,
} from '../../lib/download'
import { Spinner } from '../shared/Spinner'

type CsvTab = 'products' | 'ingredients' | 'recipes'

interface ImportSummary {
  kind: CsvTab
  imported: number
  updated: number
  skipped: number
  linked_recipes?: number
  recalculated_products?: number
  errors: string[]
}

const SAMPLE_TEMPLATES: Record<CsvTab, { filename: string; content: string; columns: string; hint: string }> = {
  products: {
    filename: 'products_template.csv',
    columns: 'id,name,category,sku,sale_price,cost_price,stock_qty,reorder_level,is_assembled,production_mode,image_url,tags',
    hint: 'Upserts products by ID (or SKU/name fallback) and auto-creates missing categories. Set is_assembled=true for kitchen dishes linked via Recipes CSV.',
    content: [
      'id,name,category,sku,sale_price,cost_price,stock_qty,reorder_level,is_assembled,production_mode,image_url,tags',
      'PROD-001,Tusker Lager 500ml,Beers,BEER-TUSK,350,210,48,12,false,one_step,,cold|bar',
      'PROD-002,Nyama Choma Platter,Kitchen,KIT-NYAMA,1200,520,0,5,true,one_step,,grill|signature',
      'PROD-003,Beef Samosa (Batch),Kitchen,KIT-SAMO,150,60,0,10,true,staged,,snack',
    ].join('\n') + '\n',
  },
  ingredients: {
    filename: 'ingredients_template.csv',
    columns: 'id,name,unit,cost_price,stock_qty,reorder_level',
    hint: 'Upserts raw kitchen ingredients by ID (or name fallback) and recalculates any already-linked recipe products.',
    content: [
      'id,name,unit,cost_price,stock_qty,reorder_level',
      'ING-001,Prime Beef Cuts,kg,650,20,5',
      'ING-002,Cooking Oil,L,280,15,3',
      'ING-003,Samosa Pastry Sheets,pcs,15,100,25',
    ].join('\n') + '\n',
  },
  recipes: {
    filename: 'recipes_template.csv',
    columns: 'products,ingredients',
    hint: 'One unique product ID per row. Separate ingredient IDs with pipes (|): use ING-001|ING-002 (defaults qty=1) or ING-001:0.5|ING-002:0.1 for exact quantities. Automatically marks products assembled and recalculates sellable stock.',
    content: [
      'products,ingredients',
      'PROD-002,ING-001:0.5|ING-002:0.1',
      'PROD-003,ING-001:0.1|ING-003:1',
    ].join('\n') + '\n',
  },
}

export function InventoryCsvModal({
  open,
  onClose,
  onImported,
}: {
  open: boolean
  onClose: () => void
  onImported: () => void
}) {
  const [activeTab, setActiveTab] = useState<CsvTab>('products')
  const [importing, setImporting] = useState(false)
  const [exporting, setExporting] = useState<CsvTab | null>(null)
  const [lastResult, setLastResult] = useState<ImportSummary | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  if (!open) return null

  async function handleFileSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setImporting(true)
    try {
      const csvText = await readAndValidateCsvFile(file)
      const res =
        activeTab === 'products'
          ? await inventoryApi.importProductsCsv(csvText)
          : activeTab === 'ingredients'
            ? await inventoryApi.importIngredientsCsv(csvText)
            : await inventoryApi.importRecipesCsv(csvText)
      const d = res.data.data
      const summary: ImportSummary = {
        kind: activeTab,
        imported: Number(d.imported ?? 0),
        updated: Number(d.updated ?? 0),
        skipped: Number(d.skipped ?? 0),
        linked_recipes: Number(d.linked_recipes ?? 0),
        recalculated_products: Number(d.recalculated_products ?? 0),
        errors: Array.isArray(d.errors) ? d.errors : [],
      }
      setLastResult(summary)
      if (activeTab === 'recipes') {
        toast.success(
          `Recipes imported: ${summary.linked_recipes} linked, ${summary.recalculated_products} stock recalculated${summary.skipped ? `, ${summary.skipped} skipped` : ''}`,
        )
      } else {
        toast.success(
          `${activeTab[0].toUpperCase() + activeTab.slice(1)} imported: ${summary.imported} new, ${summary.updated} updated${summary.skipped ? `, ${summary.skipped} skipped` : ''}`,
        )
      }
      onImported()
    } catch (err: any) {
      toast.error(apiErrorMessage(err, err?.message ?? 'CSV import failed'))
    } finally {
      setImporting(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  async function handleExport(kind: CsvTab) {
    setExporting(kind)
    try {
      const res =
        kind === 'products'
          ? await inventoryApi.exportProductsCsv()
          : kind === 'ingredients'
            ? await inventoryApi.exportIngredientsCsv()
            : await inventoryApi.exportRecipesCsv()
      const blob = res.data instanceof Blob ? res.data : new Blob([res.data], { type: 'text/csv;charset=utf-8' })
      const ok = await saveBlob(`${kind}_export.csv`, blob)
      if (ok) toast.success(`Exported ${kind}_export.csv`)
    } catch (err: any) {
      toast.error(apiErrorMessage(err, `Failed to export ${kind} CSV`))
    } finally {
      setExporting(null)
    }
  }

  async function handleDownloadTemplate(kind: CsvTab) {
    const tpl = SAMPLE_TEMPLATES[kind]
    const ok = await saveTextFile(tpl.filename, tpl.content, 'text/csv;charset=utf-8')
    if (ok) toast.success(`Downloaded ${tpl.filename}`)
  }

  const tpl = SAMPLE_TEMPLATES[activeTab]

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-3 sm:p-4 safe-bottom">
      <div className="bg-white rounded-2xl w-full max-w-2xl max-h-[90dvh] flex flex-col shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-brand-50 text-brand-600 flex items-center justify-center shrink-0">
              <FileSpreadsheet className="w-5 h-5" />
            </div>
            <div>
              <h2 className="font-bold text-lg text-slate-900">Import &amp; Export Inventory CSV</h2>
              <p className="text-xs text-slate-500">
                Recommended order: <strong>1. Products → 2. Ingredients → 3. Recipes</strong>
              </p>
            </div>
          </div>
          <button type="button" onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-500">
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-5 flex-1">
          {/* 3-Step Selector */}
          <div className="grid grid-cols-3 gap-2">
            {([
              { id: 'products' as CsvTab, step: 'Step 1', label: 'Products', icon: Package },
              { id: 'ingredients' as CsvTab, step: 'Step 2', label: 'Ingredients', icon: Soup },
              { id: 'recipes' as CsvTab, step: 'Step 3', label: 'Recipes', icon: ChefHat },
            ]).map(({ id, step, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => setActiveTab(id)}
                className={clsx(
                  'p-3 rounded-xl border-2 text-left transition-all flex flex-col gap-1',
                  activeTab === id
                    ? 'border-brand-600 bg-brand-50 text-brand-900'
                    : 'border-slate-200 hover:border-slate-300 text-slate-600 bg-white',
                )}
              >
                <div className="flex items-center justify-between">
                  <span className="text-[10px] font-bold uppercase tracking-wider opacity-70">{step}</span>
                  <Icon className="w-4 h-4" />
                </div>
                <span className="font-semibold text-sm">{label}</span>
              </button>
            ))}
          </div>

          {/* Active Tab Card */}
          <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-3">
            <p className="text-xs text-slate-600 leading-relaxed">{tpl.hint}</p>
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400 mb-1">
                Expected CSV Columns
              </p>
              <code className="block bg-white border border-slate-200 rounded-lg px-3 py-2 text-[11px] font-mono text-slate-700 overflow-x-auto whitespace-nowrap">
                {tpl.columns}
              </code>
            </div>

            <input
              ref={fileInputRef}
              type="file"
              accept={CSV_FILE_ACCEPT}
              onChange={handleFileSelected}
              className="hidden"
            />

            <div className="flex flex-wrap gap-2 pt-1">
              <button
                type="button"
                disabled={importing}
                onClick={() => fileInputRef.current?.click()}
                className="btn-primary flex-1 sm:flex-none flex items-center justify-center gap-2"
              >
                {importing ? <Spinner size="sm" /> : <Upload className="w-4 h-4" />}
                Import {activeTab[0].toUpperCase() + activeTab.slice(1)} CSV
              </button>
              <button
                type="button"
                disabled={exporting !== null}
                onClick={() => handleExport(activeTab)}
                className="btn-secondary flex items-center justify-center gap-2"
              >
                {exporting === activeTab ? <Spinner size="sm" /> : <Download className="w-4 h-4" />}
                Export {activeTab[0].toUpperCase() + activeTab.slice(1)}
              </button>
              <button
                type="button"
                onClick={() => handleDownloadTemplate(activeTab)}
                className="btn-secondary text-xs flex items-center justify-center gap-1.5"
              >
                <FileSpreadsheet className="w-3.5 h-3.5" />
                Sample Template
              </button>
            </div>
          </div>

          {/* Quick Export All Strip */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 border-t border-slate-100 pt-3">
            <span>Need a full backup of your catalogue? Export all three files separately:</span>
            <div className="flex gap-1.5 flex-wrap">
              {(['products', 'ingredients', 'recipes'] as CsvTab[]).map(k => (
                <button
                  key={k}
                  type="button"
                  disabled={exporting !== null}
                  onClick={() => handleExport(k)}
                  className="px-2.5 py-1 rounded-lg border border-slate-200 hover:bg-slate-100 text-slate-700 font-medium capitalize"
                >
                  {k}.csv
                </button>
              ))}
            </div>
          </div>

          {/* Last Import Summary */}
          {lastResult && (
            <div
              className={clsx(
                'rounded-xl border p-4 space-y-2',
                lastResult.errors.length > 0
                  ? 'bg-amber-50 border-amber-200'
                  : 'bg-emerald-50 border-emerald-200',
              )}
            >
              <div className="flex items-center gap-2 font-semibold text-sm text-slate-900">
                {lastResult.errors.length > 0 ? (
                  <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
                ) : (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                )}
                <span className="capitalize">{lastResult.kind} Import Summary</span>
              </div>
              <div className="flex flex-wrap gap-3 text-xs text-slate-700">
                <span><strong>{lastResult.imported}</strong> new</span>
                <span><strong>{lastResult.updated}</strong> updated</span>
                {lastResult.linked_recipes ? (
                  <span><strong>{lastResult.linked_recipes}</strong> recipes linked</span>
                ) : null}
                {lastResult.recalculated_products ? (
                  <span><strong>{lastResult.recalculated_products}</strong> product stocks recalculated</span>
                ) : null}
                <span><strong>{lastResult.skipped}</strong> skipped</span>
              </div>
              {lastResult.errors.length > 0 && (
                <div className="max-h-36 overflow-y-auto bg-white/80 rounded-lg border border-amber-200 p-2.5 text-[11px] font-mono text-amber-900 space-y-1">
                  {lastResult.errors.map((err, i) => (
                    <div key={i}>{err}</div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="px-5 py-3 border-t border-slate-100 bg-slate-50 flex justify-end shrink-0">
          <button type="button" onClick={onClose} className="btn-secondary">
            Done
          </button>
        </div>
      </div>
    </div>
  )
}
