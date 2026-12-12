// dashboard.ts
// 经营看板：汇总本地入库记录、库存台账和炒菜机出锅记录
// 不引入第三方图表库，品类堆叠条和库存健康柱状图全部用 WXML + Less 实现

import { getInventoryStatus } from '../../utils/inventory'
import { copyText } from '../../utils/native'

// 本地缓存键名：与首页入库、炒菜机台的键名保持一致
const STOCK_IN_KEY = 'STOCK_IN_RECORDS'
const COOK_RECORD_KEY = 'ROBOT_COOK_RECORDS'

// AI 每自动录入一单，按节省 3 分钟估算
const AI_MINUTES_PER_DOC = 3

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

// 采购品类配色：与首页食材徽章保持一致，蔬菜绿 / 肉禽红 / 调料琥珀 / 粮油蓝
const PURCHASE_CATEGORY_DEFS = [
  { name: '蔬菜', className: 'purchase-veg' },
  { name: '肉禽', className: 'purchase-meat' },
  { name: '调料', className: 'purchase-seasoning' },
  { name: '粮油', className: 'purchase-grain' },
  { name: '其他', className: 'purchase-other' },
]

// 首页保存的入库记录结构（categoryAmounts 是后加的，老记录可能没有）
interface StockInRecord {
  id: number
  time: string
  count: number
  totalAmount: number
  categoryAmounts?: Record<string, number>
}

// 炒菜机保存的出锅记录结构
interface CookRecord {
  id: number
  dateKey: string
  time: string
  dishName: string
  source?: string
}

// 品类支出图表里的一项
interface PurchaseCategory {
  name: string
  className: string
  amount: number
  percent: number
  amountText: string
  percentText: string
}

// 库存健康柱状图里的一项
interface InventoryHealthItem {
  name: string
  amount: number
  unit: string
  safeStock: number
  low: boolean
  ratio: number
  percent: number
  stateText: string
  stateClass: string
  fillClass: string
  suggestedPurchase: number
}

// 保留两位小数，避免金额出现浮点尾巴
function roundTo2(value: number): number {
  return Math.round(value * 100) / 100
}

// 金额格式化：去掉多余的 .00，并加上千分位，方便在指标卡里阅读
function formatMoney(value: number): string {
  const text = roundTo2(value)
    .toFixed(2)
    .replace(/\.00$/, '')
    .replace(/(\.\d)0$/, '$1')
  const parts = text.split('.')
  parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return parts.join('.')
}

// 日期键：2026-12-11
function formatDateKey(date: Date): string {
  const pad = (num: number): string => (num < 10 ? '0' + num : '' + num)
  return (
    date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
  )
}

// 带星期的日期文本：2026-12-11 周五
function formatDateLabel(date: Date): string {
  return formatDateKey(date) + ' ' + WEEKDAYS[date.getDay()]
}

// 从完整时间文本里取出 HH:mm，日报里不重复显示日期
function formatShortTime(time: string): string {
  const parts = time.split(' ')
  if (parts.length > 1) {
    return parts[1].slice(0, 5)
  }
  return time
}

// 把总分钟数转换成适合指标卡展示的数值和单位
function formatSavedTime(totalMinutes: number): { value: string; unit: string } {
  if (totalMinutes >= 60) {
    return {
      value: String(Math.round((totalMinutes / 60) * 10) / 10),
      unit: '小时',
    }
  }
  return { value: String(totalMinutes), unit: '分钟' }
}

// 检查本地缓存里的一条入库记录是否合法
function isStockInRecord(value: unknown): value is StockInRecord {
  if (!value || typeof value !== 'object') {
    return false
  }
  const item = value as StockInRecord
  return (
    typeof item.time === 'string' &&
    typeof item.count === 'number' &&
    typeof item.totalAmount === 'number' &&
    !isNaN(item.totalAmount)
  )
}

// 读取入库记录；格式不正确的条目直接跳过，避免看板被脏数据拖垮
function loadStockInRecords(): StockInRecord[] {
  const saved = wx.getStorageSync(STOCK_IN_KEY)
  if (!Array.isArray(saved)) {
    return []
  }

  const records: StockInRecord[] = []
  saved.forEach((value) => {
    if (!isStockInRecord(value)) {
      return
    }

    // 品类明细可能是老记录缺失或缓存被改坏，这里重新清洗一遍
    let categoryAmounts: Record<string, number> | undefined
    if (value.categoryAmounts && typeof value.categoryAmounts === 'object') {
      const cleanAmounts: Record<string, number> = {}
      Object.keys(value.categoryAmounts).forEach((name) => {
        const amount = value.categoryAmounts ? value.categoryAmounts[name] : 0
        if (typeof amount === 'number' && !isNaN(amount) && amount > 0) {
          cleanAmounts[name] = amount
        }
      })
      if (Object.keys(cleanAmounts).length > 0) {
        categoryAmounts = cleanAmounts
      }
    }

    records.push({
      id: typeof value.id === 'number' ? value.id : 0,
      time: value.time,
      count: value.count,
      totalAmount: value.totalAmount,
      categoryAmounts: categoryAmounts,
    })
  })

  return records
}

// 检查本地缓存里的一条出锅记录是否合法
function isCookRecord(value: unknown): value is CookRecord {
  if (!value || typeof value !== 'object') {
    return false
  }
  const item = value as CookRecord
  return (
    typeof item.dateKey === 'string' &&
    typeof item.time === 'string' &&
    typeof item.dishName === 'string' &&
    item.dishName !== ''
  )
}

// 读取炒菜机出锅记录
function loadCookRecords(): CookRecord[] {
  const saved = wx.getStorageSync(COOK_RECORD_KEY)
  if (!Array.isArray(saved)) {
    return []
  }
  return saved.filter(isCookRecord)
}

// 汇总今日采购品类：四个主品类固定展示，其他品类统一并入「其他」
function buildPurchaseCategories(records: StockInRecord[]): {
  categories: PurchaseCategory[]
  totalText: string
  hasTodayPurchase: boolean
} {
  const amountMap: Record<string, number> = {
    蔬菜: 0,
    肉禽: 0,
    调料: 0,
    粮油: 0,
    其他: 0,
  }

  let recordTotal = 0
  let knownTotal = 0

  records.forEach((record) => {
    recordTotal += record.totalAmount

    const breakdown = record.categoryAmounts
    if (!breakdown) {
      // 老记录没有品类明细，整单金额会落到「其他」，不编造分类
      return
    }

    Object.keys(breakdown).forEach((name) => {
      const amount = breakdown[name]
      if (typeof amount !== 'number' || isNaN(amount) || amount <= 0) {
        return
      }

      const targetName = amountMap[name] === undefined ? '其他' : name
      amountMap[targetName] += amount
      knownTotal += amount
    })
  })

  // 品类明细比整单总额少时，差额归入「其他」，保证堆叠条总和等于今日总支出
  if (recordTotal > knownTotal + 0.01) {
    amountMap['其他'] += recordTotal - knownTotal
  }

  // 极端脏数据下明细可能比总额还大，以较大值为分母，避免占比超过 100%
  const chartTotal = Math.max(recordTotal, knownTotal)

  const categories: PurchaseCategory[] = []
  PURCHASE_CATEGORY_DEFS.forEach((def) => {
    const amount = roundTo2(amountMap[def.name])
    if (def.name === '其他' && amount <= 0) {
      return
    }

    const percent =
      chartTotal > 0 ? Math.round((amount / chartTotal) * 1000) / 10 : 0
    categories.push({
      name: def.name,
      className: def.className,
      amount: amount,
      percent: percent,
      amountText: formatMoney(amount),
      percentText: String(percent),
    })
  })

  return {
    categories: categories,
    totalText: formatMoney(chartTotal),
    hasTodayPurchase: records.length > 0 && chartTotal > 0,
  }
}

// 把库存台账整理成健康度柱状图数据：按余量 / 安全线从低到高排序
function buildHealthItems(): {
  items: InventoryHealthItem[]
  lowCount: number
} {
  const items = getInventoryStatus().map((item): InventoryHealthItem => {
    const ratio = item.safeStock > 0 ? item.amount / item.safeStock : 0
    const isWarn = !item.low && ratio < 1.3

    return {
      name: item.name,
      amount: item.amount,
      unit: item.unit,
      safeStock: item.safeStock,
      low: item.low,
      ratio: ratio,
      percent: Math.min(100, Math.max(0, Math.round(ratio * 100))),
      stateText: item.low ? '缺货' : isWarn ? '临界' : '充足',
      stateClass: item.low
        ? 'health-state-low'
        : isWarn
        ? 'health-state-warn'
        : 'health-state-ok',
      fillClass: item.low
        ? 'health-fill-low'
        : isWarn
        ? 'health-fill-warn'
        : 'health-fill-ok',
      suggestedPurchase: item.low
        ? Math.max(1, Math.ceil(item.safeStock - item.amount))
        : 0,
    }
  })

  items.sort((a, b) => a.ratio - b.ratio)

  return {
    items: items,
    lowCount: items.filter((item) => item.low).length,
  }
}

Component({
  data: {
    // 今天的日期文本，例如“2026-12-11 周五”
    todayText: '',

    // ===== 2×2 经营指标 =====
    totalPurchaseText: '0',
    stockInCount: 0,
    cookedPortions: 0,
    savedTimeValue: '0',
    savedTimeUnit: '分钟',
    todayPurchaseText: '0',
    todayStockInCount: 0,
    todayCookedCount: 0,

    // ===== 今日采购品类支出 =====
    todayPurchaseTotalText: '0',
    hasTodayPurchase: false,
    purchaseCategories: [] as PurchaseCategory[],

    // ===== 库存健康度 =====
    healthItems: [] as InventoryHealthItem[],
    lowStockCount: 0,

    // 原始记录用于生成日报，页面本身不直接渲染
    stockInRecords: [] as StockInRecord[],
    cookRecords: [] as CookRecord[],

    // ===== 日报弹窗 =====
    reportOpen: false,
    reportText: '',
  },

  lifetimes: {
    attached() {
      this.refreshDashboard()
    },
  },

  pageLifetimes: {
    // 从入库页或炒菜机台切回来时重新汇总，保证数据是最新的
    show() {
      this.refreshDashboard()
    },
  },

  methods: {
    // 右上角转发：把经营看板分享给后厨管理员
    onShareAppMessage() {
      return {
        title: '后厨经营看板：采购支出、库存健康与今日运营日报',
        path: '/pages/dashboard/dashboard',
      }
    },

    // 重新读取三类本地数据并计算所有卡片和图表
    refreshDashboard() {
      const now = new Date()
      const todayKey = formatDateKey(now)
      const stockInRecords = loadStockInRecords()
      const cookRecords = loadCookRecords()

      // 今日数据用于品类支出和日报
      const todayStockRecords = stockInRecords.filter(
        (record) => record.time.indexOf(todayKey) === 0
      )
      const todayCookRecords = cookRecords.filter(
        (record) => record.dateKey === todayKey
      )

      const totalPurchase = stockInRecords.reduce(
        (sum, record) => sum + record.totalAmount,
        0
      )
      const todayPurchase = todayStockRecords.reduce(
        (sum, record) => sum + record.totalAmount,
        0
      )

      const purchaseData = buildPurchaseCategories(todayStockRecords)
      const healthData = buildHealthItems()
      const savedTime = formatSavedTime(stockInRecords.length * AI_MINUTES_PER_DOC)

      this.setData({
        todayText: formatDateLabel(now),
        totalPurchaseText: formatMoney(totalPurchase),
        stockInCount: stockInRecords.length,
        cookedPortions: cookRecords.length,
        savedTimeValue: savedTime.value,
        savedTimeUnit: savedTime.unit,
        todayPurchaseText: formatMoney(todayPurchase),
        todayStockInCount: todayStockRecords.length,
        todayCookedCount: todayCookRecords.length,
        todayPurchaseTotalText: purchaseData.totalText,
        hasTodayPurchase: purchaseData.hasTodayPurchase,
        purchaseCategories: purchaseData.categories,
        healthItems: healthData.items,
        lowStockCount: healthData.lowCount,
        stockInRecords: stockInRecords,
        cookRecords: cookRecords,
      })
    },

    // 生成《今日后厨运营日报》：纯文本排版，弹窗预览并自动复制
    generateDailyReport() {
      const now = new Date()
      const todayKey = formatDateKey(now)
      const todayText = formatDateLabel(now)
      const todayStockRecords = this.data.stockInRecords.filter(
        (record) => record.time.indexOf(todayKey) === 0
      )
      const todayCookRecords = this.data.cookRecords.filter(
        (record) => record.dateKey === todayKey
      )
      const categories = buildPurchaseCategories(todayStockRecords).categories
      const lowItems = this.data.healthItems.filter((item) => item.low)

      const todayPurchase = todayStockRecords.reduce(
        (sum, record) => sum + record.totalAmount,
        0
      )

      const lines: string[] = []
      lines.push('《今日后厨运营日报》')
      lines.push(todayText)
      lines.push('────────────────')
      lines.push('')

      // ===== 今日采购明细 =====
      lines.push('【今日采购】')
      if (todayStockRecords.length === 0) {
        lines.push('· 今日暂无入库记录')
      } else {
        lines.push(
          `· 共 ${todayStockRecords.length} 单，合计 ¥${formatMoney(todayPurchase)}`
        )
        todayStockRecords.forEach((record) => {
          lines.push(
            `· ${formatShortTime(record.time)} 入库 ${record.count} 项，¥${formatMoney(
              record.totalAmount
            )}`
          )
        })

        const categoryText = categories
          .filter((category) => category.amount > 0)
          .map(
            (category) =>
              `${category.name} ¥${category.amountText}（${category.percentText}%）`
          )
          .join('｜')
        if (categoryText !== '') {
          lines.push('· 品类支出：' + categoryText)
        }
      }
      lines.push('')

      // ===== 当前库存余量 =====
      lines.push('【当前库存】')
      if (this.data.healthItems.length === 0) {
        lines.push('· 库存台账为空')
      } else {
        this.data.healthItems.forEach((item) => {
          const lowTag = item.low ? '（缺货）' : ''
          lines.push(
            `· ${item.name} ${item.amount}${item.unit} / 安全线 ${item.safeStock}${item.unit}${lowTag}`
          )
        })
      }
      lines.push('')

      // ===== 缺货采购建议 =====
      lines.push('【缺货采购建议】')
      if (lowItems.length === 0) {
        lines.push('· 暂无缺货，库存整体健康')
      } else {
        lowItems.forEach((item) => {
          lines.push(
            `· ${item.name}：余 ${item.amount}${item.unit}，低于安全线 ${item.safeStock}${item.unit}，建议补货 ≥ ${item.suggestedPurchase}${item.unit}`
          )
        })
      }
      lines.push('')

      // ===== 炒菜机运行次数 =====
      lines.push('【炒菜机运行】')
      if (todayCookRecords.length === 0) {
        lines.push('· 今日暂无出锅记录')
      } else {
        const dishCounts: Record<string, number> = {}
        todayCookRecords.forEach((record) => {
          dishCounts[record.dishName] = (dishCounts[record.dishName] || 0) + 1
        })
        const dishText = Object.keys(dishCounts)
          .map((name) => `${name}×${dishCounts[name]}`)
          .join('、')
        lines.push(
          `· 今日运行 ${todayCookRecords.length} 次，出锅 ${todayCookRecords.length} 份`
        )
        lines.push('· 菜品分布：' + dishText)
      }
      lines.push('')

      // ===== 效率小结 =====
      lines.push('【效率小结】')
      lines.push(
        `· AI 自动录入 ${todayStockRecords.length} 单，预计节省 ${
          todayStockRecords.length * AI_MINUTES_PER_DOC
        } 分钟`
      )
      lines.push('')
      lines.push('—— 数据来自本地入库、库存与炒菜记录')

      const reportText = lines.join('\n')
      this.setData({
        reportText: reportText,
        reportOpen: true,
      })

      // copyText 内部调用 wx.setClipboardData，成功后会自动提示“已复制”
      copyText(reportText)
    },

    // 再次复制当前日报
    copyReport() {
      if (this.data.reportText === '') {
        wx.showToast({
          title: '暂无可复制的日报',
          icon: 'none',
        })
        return
      }
      copyText(this.data.reportText)
    },

    // 关闭日报预览弹窗
    closeReport() {
      this.setData({
        reportOpen: false,
      })
    },

    // 阻止日报弹窗背后的页面跟着滚动
    preventMove() {
      // 空方法：catchtouchmove 只负责拦截手势
    },
  },
})
