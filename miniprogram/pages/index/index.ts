// index.ts
// 首页：后厨手写进货单识别与入库
// 配置了真实 API Key 时调用 DeepSeek 视觉大模型识别图片；未配置时自动降级为本地模拟数据

import { DEEPSEEK_API_KEY, API_URL, MODEL_NAME } from '../../config.local'
import { compressImage, readImageAsBase64 } from '../../utils/image'
import { logInfo, logError } from '../../utils/logger'
import { ensureNetworkAvailable } from '../../utils/network'
import { copyText, vibrateShortMedium } from '../../utils/native'
import {
  addStock,
  getInventoryStatus,
  resetInventory,
  setStockAmount,
  IngredientConsumption,
  InventoryStatusItem,
  InventoryUnit,
} from '../../utils/inventory'

// 食材记录的类型定义：与后端约定的标准 JSON 结构
interface Ingredient {
  id: number          // 记录编号
  name: string        // 食材名称
  quantity: number    // 数量
  unit: string        // 单位（斤、箱、袋等）
  unitPrice: number | null // 单价；null 表示单据上字迹模糊、无法识别
  totalPrice: number | null // 小计；null 表示单价或数量还没填完整
  priceUnclear: boolean    // 单价是否仍模糊、等待人工复核（控制红色警告）
  requiresReview: boolean  // 识别时这条数据是否需要人工复核（控制是否显示复核提示）
  quantityInput: string    // 数量输入框里的原始文本，便于输入框回显
  unitPriceInput: string   // 单价输入框里的原始文本，便于输入框回显
  subtotalText: string     // 小计的展示文本（例如“¥50”“待补充数量”）
  categoryName: string     // 品类名称（蔬菜 / 肉禽 / 调料 / 粮油等）
  categoryClass: string    // 品类徽章的样式类名，对应 index.less 里的配色
  categoryIcon: string     // 品类徽章上的小图标
}

// 本地入库记录的类型定义
interface StockRecord {
  id: number          // 入库时的时间戳，既作唯一编号，也方便排序
  time: string        // 入库时间（格式化后的文本）
  count: number       // 食材条数
  totalAmount: number // 整张单据的合计金额
  // 品类 -> 金额：经营看板用它统计今日蔬菜、肉禽、调料、粮油的支出占比
  // 老记录可能没有这个字段，看板会把无法归类的金额放进「其他」
  categoryAmounts?: Record<string, number>
}

// 本地缓存中保存入库记录用的键名
const STORAGE_KEY = 'STOCK_IN_RECORDS'

// config.local.ts 里的默认占位符：Key 和它一样就说明还没配置真实密钥
const API_KEY_PLACEHOLDER = 'sk-请在此替换为你的DeepSeek密钥'

// 视觉模型的提示词：要求只返回 JSON 数组，字段与 Ingredient 结构对应
const RECOGNIZE_PROMPT = `你是一名后厨进货单识别助手。请识别这张手写进货单图片里的全部食材记录，并严格只输出一个 JSON 数组，不要输出任何解释、Markdown 代码块或其他文字。

数组每一项必须包含以下字段：
- name：食材名称，字符串
- quantity：数量，数字
- unit：单位，字符串，例如“斤”“箱”“袋”
- unitPrice：单价，数字，单位元。字迹模糊或缺失时填 0
- totalPrice：该项总价，数字，单位元。无法确认时填 0
- priceUnclear：布尔值，单价缺失或字迹模糊时为 true，否则为 false

示例：
[{"name":"土豆","quantity":20,"unit":"斤","unitPrice":2.5,"totalPrice":50,"priceUnclear":false}]

不要编造价格；看不清的单价请按上面的规则标记为 priceUnclear=true。`

// 模拟 AI 识别返回的食材数据（未配置 API Key 时使用）
// 故意保留 1 条“单价模糊”的记录，方便演示人工复核流程
const MOCK_INGREDIENTS: Ingredient[] = [
  {
    id: 1,
    name: '土豆',
    quantity: 20,
    unit: '斤',
    unitPrice: 2.5,
    totalPrice: 50,
    priceUnclear: false,
    requiresReview: false,
    quantityInput: '20',
    unitPriceInput: '2.5',
    subtotalText: '¥50',
    categoryName: '蔬菜',
    categoryClass: 'cat-veg',
    categoryIcon: '🥬',
  },
  {
    id: 2,
    name: '五花肉',
    quantity: 10,
    unit: '斤',
    unitPrice: 15,
    totalPrice: 150,
    priceUnclear: false,
    requiresReview: false,
    quantityInput: '10',
    unitPriceInput: '15',
    subtotalText: '¥150',
    categoryName: '肉禽',
    categoryClass: 'cat-meat',
    categoryIcon: '🥩',
  },
  {
    id: 3,
    name: '青椒',
    quantity: 8,
    unit: '斤',
    unitPrice: null,
    totalPrice: null,
    priceUnclear: true,
    requiresReview: true,
    quantityInput: '8',
    unitPriceInput: '',
    subtotalText: '待复核对账',
    categoryName: '蔬菜',
    categoryClass: 'cat-veg',
    categoryIcon: '🥬',
  },
]

// ===== 食材品类识别：根据名称给卡片配一个彩色徽章 =====
// 徽章只是展示层的分类，不参与库存计算，所以用最简单的关键词匹配就够了
interface IngredientCategory {
  categoryName: string  // 徽章文字
  categoryClass: string // 徽章配色类名，对应 index.less
  categoryIcon: string  // 徽章小图标
}

interface CategoryRule extends IngredientCategory {
  keywords: string[] // 名称里包含任意一个关键词，就归入这个品类
}

// 规则按“越具体越靠前”的顺序排列：
// 调料最先判断，避免“食用油”“花椒”被后面的规则误伤；
// 蛋奶放在粮油前面，避免“奶油”“黄油”被当成粮油；
// 水产放在肉禽前面，避免“鱼”“虾”被“肉”类规则抢走。
const CATEGORY_RULES: CategoryRule[] = [
  {
    categoryName: '调料',
    categoryClass: 'cat-seasoning',
    categoryIcon: '🧂',
    keywords: [
      '盐', '糖', '酱油', '生抽', '老抽', '醋', '料酒', '蚝油', '味精',
      '鸡精', '胡椒', '花椒', '八角', '桂皮', '香叶', '孜然', '咖喱',
      '豆瓣', '淀粉', '干辣椒', '辣椒粉', '五香粉', '十三香',
    ],
  },
  {
    categoryName: '蛋奶',
    categoryClass: 'cat-dairy',
    categoryIcon: '🥚',
    keywords: [
      '鸡蛋', '鸭蛋', '鹅蛋', '蛋', '牛奶', '奶油', '黄油', '芝士',
      '奶酪', '酸奶', '炼乳',
    ],
  },
  {
    categoryName: '水产',
    categoryClass: 'cat-seafood',
    categoryIcon: '🐟',
    keywords: [
      '鱼', '虾', '蟹', '蛤蜊', '花蛤', '蛏子', '扇贝', '海螺', '田螺',
      '鱿鱼', '章鱼', '海参', '海带', '紫菜', '海鲜',
    ],
  },
  {
    categoryName: '粮油',
    categoryClass: 'cat-grain',
    categoryIcon: '🌾',
    keywords: [
      '食用油', '花生油', '菜籽油', '玉米油', '橄榄油', '香油', '调和油',
      '油', '大米', '糯米', '小米', '米', '面粉', '面条', '挂面', '粉丝',
      '粉条', '杂粮',
    ],
  },
  {
    categoryName: '肉禽',
    categoryClass: 'cat-meat',
    categoryIcon: '🥩',
    keywords: [
      '猪肉', '牛肉', '羊肉', '鸡肉', '鸭肉', '鹅肉', '五花肉', '排骨',
      '猪蹄', '里脊', '牛腩', '鸡翅', '鸡腿', '鸡胸', '肉末', '肉馅',
      '香肠', '火腿', '培根', '腊肉', '肉', '鸡', '鸭', '鹅', '猪',
      '牛', '羊',
    ],
  },
  {
    categoryName: '蔬菜',
    categoryClass: 'cat-veg',
    categoryIcon: '🥬',
    keywords: [
      '土豆', '番茄', '西红柿', '青椒', '尖椒', '彩椒', '白菜', '青菜',
      '菠菜', '生菜', '油麦菜', '黄瓜', '萝卜', '茄子', '豆角', '四季豆',
      '西兰花', '花菜', '芹菜', '韭菜', '香菜', '葱', '姜', '蒜', '藕',
      '山药', '南瓜', '冬瓜', '丝瓜', '苦瓜', '蘑菇', '香菇', '木耳',
      '金针菇', '豆芽', '豆腐', '豆干', '腐竹',
    ],
  },
]

// 按名称匹配品类；一个都没匹配上时归入灰色的「其他」
function getCategory(name: string): IngredientCategory {
  const cleanName = name.trim()

  for (let i = 0; i < CATEGORY_RULES.length; i++) {
    const rule = CATEGORY_RULES[i]
    for (let j = 0; j < rule.keywords.length; j++) {
      if (cleanName.indexOf(rule.keywords[j]) !== -1) {
        return {
          categoryName: rule.categoryName,
          categoryClass: rule.categoryClass,
          categoryIcon: rule.categoryIcon,
        }
      }
    }
  }

  return { categoryName: '其他', categoryClass: 'cat-other', categoryIcon: '🍽' }
}

// 保留两位小数，避免出现 0.30000000000000004 这类浮点数误差
function roundTo2(value: number): number {
  return Math.round(value * 100) / 100
}

// 把进货单上的数量换算成库存统一使用的单位（克 / 毫升）
// 1 斤 = 500 克；箱、袋等包装单位无法精确换算，演示中先把数字直接记入克
function convertToStockUnit(
  quantity: number,
  unit: string
): { amount: number; unit: InventoryUnit } {
  const text = unit.trim().toLowerCase()

  if (text === '斤') {
    return { amount: quantity * 500, unit: 'g' }
  }
  if (text === '公斤' || text === '千克' || text === 'kg') {
    return { amount: quantity * 1000, unit: 'g' }
  }
  if (text === '克' || text === 'g') {
    return { amount: quantity, unit: 'g' }
  }
  if (text === '毫升' || text === 'ml') {
    return { amount: quantity, unit: 'ml' }
  }
  if (text === '升' || text === 'l') {
    return { amount: quantity * 1000, unit: 'ml' }
  }

  return { amount: quantity, unit: 'g' }
}

// 重算单条食材的小计：数量或单价不合法时，小计显示为待补充
function refreshItemCalc(item: Ingredient): void {
  const unitPrice = item.unitPrice

  // 单价为空或不是正数：保持红色复核状态，等待人工填写
  if (unitPrice === null || unitPrice <= 0) {
    item.priceUnclear = true
    item.totalPrice = null
    item.subtotalText = '待复核对账'
    return
  }
  item.priceUnclear = false

  // 数量为空或不是正数：先把问题说清楚，别把小计算成 0 误导用户
  if (item.quantity <= 0) {
    item.totalPrice = null
    item.subtotalText = '待补充数量'
    return
  }

  // 数量和单价都合法：小计 = 数量 × 单价
  item.totalPrice = roundTo2(item.quantity * unitPrice)
  item.subtotalText = '¥' + item.totalPrice
}

// 重算整张单据：更新每条小计，并返回整单合计和“是否还有未补全的条目”
// 所有改动名称、数量、单价的地方都调用它，保证页面上的数字永远同步
function recalcIngredients(
  ingredients: Ingredient[]
): { totalAmount: number; hasUnclear: boolean } {
  let totalAmount = 0
  let hasUnclear = false

  ingredients.forEach((item) => {
    refreshItemCalc(item)

    // 名称、数量、单价任意一项没填完整，都先不允许入库
    if (item.name.trim() === '' || item.totalPrice === null) {
      hasUnclear = true
    }
    if (item.totalPrice !== null) {
      totalAmount += item.totalPrice
    }
  })

  return { totalAmount: roundTo2(totalAmount), hasUnclear: hasUnclear }
}

// 统一生成页面要更新的三块数据：食材列表、合计金额、待复核状态
// 每个修改入口都调用它，就不会出现“某处改了忘记同步合计”的问题
function buildIngredientData(ingredients: Ingredient[]): {
  ingredients: Ingredient[]
  totalAmount: number
  hasUnclear: boolean
} {
  const summary = recalcIngredients(ingredients)
  return {
    ingredients: ingredients,
    totalAmount: summary.totalAmount,
    hasUnclear: summary.hasUnclear,
  }
}

// 把时间格式化成“2026-12-11 18:30:25”，方便在记录列表里直接阅读
function formatTime(date: Date): string {
  const pad = (num: number): string => (num < 10 ? '0' + num : '' + num)
  return (
    date.getFullYear() +
    '-' +
    pad(date.getMonth() + 1) +
    '-' +
    pad(date.getDate()) +
    ' ' +
    pad(date.getHours()) +
    ':' +
    pad(date.getMinutes()) +
    ':' +
    pad(date.getSeconds())
  )
}

// 统计“今天”的入库笔数和采购总额，给顶部「后厨数字中枢」卡片使用
// 入库记录的 time 形如“2026-12-11 18:30:25”，前 10 位就是日期
function computeTodayStats(records: StockRecord[]): {
  todayBatches: number
  todayAmountText: string
} {
  const today = formatTime(new Date()).slice(0, 10)
  let todayBatches = 0
  let todayAmount = 0

  records.forEach((record) => {
    if (record.time.indexOf(today) === 0) {
      todayBatches += 1
      todayAmount += record.totalAmount
    }
  })

  // 金额去掉多余的 .00 和末尾的 0，避免中枢卡片里的数字太长
  const amountText = roundTo2(todayAmount)
    .toFixed(2)
    .replace(/\.00$/, '')
    .replace(/(\.\d)0$/, '$1')

  return {
    todayBatches: todayBatches,
    todayAmountText: amountText,
  }
}

// 判断 API Key 是否已经配置：空字符串或仍是占位符都视为未配置
function isApiKeyConfigured(): boolean {
  const key = DEEPSEEK_API_KEY.trim()
  return key !== '' && key !== API_KEY_PLACEHOLDER
}

// 清理模型返回内容：去掉可能包裹在外的 ```json 和 ``` 标记
function cleanJsonText(content: string): string {
  let text = content.trim()

  // 先匹配完整的代码块（可能带 json 标记），把代码块里的内容取出来
  const codeBlock = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (codeBlock) {
    text = codeBlock[1]
  } else {
    // 没有完整代码块时，直接移除零散的 ```json 和 ``` 标记
    text = text.replace(/```json/gi, '').replace(/```/g, '')
  }

  text = text.trim()

  // 有些模型会在 JSON 前后加说明文字，这里截取第一个 [ 到最后一个 ] 之间的内容
  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  if (start !== -1 && end > start) {
    text = text.slice(start, end + 1)
  }

  return text.trim()
}

// 把数字字段转成 number；不是合法数字时使用默认值
function toNumber(value: unknown, defaultValue: number): number {
  const num = Number(value)
  return isNaN(num) ? defaultValue : num
}

// 把模型返回的原始条目整理成页面使用的 Ingredient 结构
function normalizeIngredients(rawList: unknown[]): Ingredient[] {
  const ingredients: Ingredient[] = []

  rawList.forEach((rawItem) => {
    if (!rawItem || typeof rawItem !== 'object') {
      return
    }

    const item = rawItem as Record<string, unknown>
    const name = String(item.name === undefined ? '' : item.name).trim()
    if (name === '') {
      return // 没有名称的脏数据直接跳过
    }

    const quantity = toNumber(item.quantity, 1)
    const safeQuantity = quantity > 0 ? quantity : 1
    const unit = String(item.unit === undefined ? '' : item.unit).trim() || '份'
    const unitPrice = roundTo2(toNumber(item.unitPrice, 0))
    // 根据名称提前算好品类，页面直接拿它渲染彩色徽章
    const category = getCategory(name)

    // 单价缺失、为 0，或模型标记为模糊时，统一走人工复核流程
    const priceUnclear = item.priceUnclear === true || unitPrice <= 0

    if (priceUnclear) {
      ingredients.push({
        id: ingredients.length + 1,
        name: name,
        quantity: safeQuantity,
        unit: unit,
        unitPrice: null,
        totalPrice: null,
        priceUnclear: true,
        requiresReview: true,
        quantityInput: String(safeQuantity),
        unitPriceInput: '',
        subtotalText: '待复核对账',
        ...category,
      })
      return
    }

    ingredients.push({
      id: ingredients.length + 1,
      name: name,
      quantity: safeQuantity,
      unit: unit,
      unitPrice: unitPrice,
      // 小计统一按“数量 × 单价”计算，保证用户改数字后金额对得上
      totalPrice: roundTo2(safeQuantity * unitPrice),
      priceUnclear: false,
      requiresReview: false,
      quantityInput: String(safeQuantity),
      unitPriceInput: String(unitPrice),
      subtotalText: '¥' + roundTo2(safeQuantity * unitPrice),
      ...category,
    })
  })

  return ingredients
}

// 从 OpenAI 兼容格式的响应中取出模型文字内容
function extractMessageContent(responseData: unknown): string {
  const data = responseData as {
    choices?: Array<{ message?: { content?: unknown } }>
  }
  const choice = data.choices && data.choices[0]
  const content = choice && choice.message ? choice.message.content : undefined

  if (typeof content === 'string' && content.trim() !== '') {
    return content
  }

  // 少数情况下 content 会拆成数组，这里把其中的 text 片段拼起来
  if (Array.isArray(content)) {
    const text = content
      .map((part) => {
        if (part && typeof part === 'object' && 'text' in part) {
          return String((part as { text: unknown }).text)
        }
        return ''
      })
      .join('')
    if (text.trim() !== '') {
      return text
    }
  }

  throw new Error('视觉模型没有返回识别内容')
}

// 解析模型文字：清理代码块标记 -> JSON.parse -> 整理成食材列表
function parseIngredientsFromContent(content: string): Ingredient[] {
  const jsonText = cleanJsonText(content)
  const parsed: unknown = JSON.parse(jsonText)

  if (!Array.isArray(parsed)) {
    throw new Error('AI 返回的数据格式不正确，请重试')
  }

  const ingredients = normalizeIngredients(parsed)
  if (ingredients.length === 0) {
    throw new Error('未识别到任何食材，请换一张更清晰的照片重试')
  }
  return ingredients
}

// 根据 HTTP 状态码给出易懂的错误说明
function getHttpErrorMessage(statusCode: number): string {
  if (statusCode === 401 || statusCode === 403) {
    return (
      'API Key 无效或没有访问权限（HTTP ' +
      statusCode +
      '），请检查 config.local.ts 中的密钥'
    )
  }
  if (statusCode === 429) {
    return '请求太频繁或额度不足（HTTP 429），请稍后再试'
  }
  return '识别接口返回异常（HTTP ' + statusCode + '），请稍后重试'
}

// 识别流程的阶段名称：出错时同时写进实时日志和失败弹窗，方便定位是哪一步
type RecognizeStep = '压缩图片' | '读取图片' | '请求接口' | '解析结果'

// 一次识别失败的完整诊断信息：弹窗和实时日志都从这里取数据
interface RecognizeErrorDetail {
  step: RecognizeStep         // 出错的阶段
  statusCode: number | string // 接口状态码；还没拿到响应时填“无”
  errMsg: string              // 最原始的报错文本，方便测试者截图反馈
  data?: unknown              // 接口返回的原始数据，排查用（上报前会自动截断）
}

// 给普通 Error 挂上诊断信息，这样一路抛到页面时不会把原因丢掉
type RecognizeError = Error & { detail?: RecognizeErrorDetail }

function createRecognizeError(
  message: string,
  detail: RecognizeErrorDetail
): RecognizeError {
  const error: RecognizeError = new Error(message)
  error.detail = detail
  return error
}

// 从异常里取诊断信息；万一没有挂载信息，就按当前阶段生成一条兜底
function getRecognizeDetail(
  error: unknown,
  fallbackStep: RecognizeStep
): RecognizeErrorDetail {
  if (error && typeof error === 'object' && 'detail' in error) {
    const detail = (error as RecognizeError).detail
    if (detail) {
      return detail
    }
  }

  return {
    step: fallbackStep,
    statusCode: '无',
    errMsg: error instanceof Error ? error.message : String(error),
  }
}

// 从接口返回体里提取服务端错误说明，尽量把“真实原因”带给用户
function extractApiErrorMessage(data: unknown): string {
  if (data && typeof data === 'object') {
    const body = data as { error?: { message?: unknown } }
    if (body.error && body.error.message) {
      return String(body.error.message)
    }
  }
  return ''
}

// 弹窗内容太长会挤在一起，这里只保留前面 200 个字符
function shortenForModal(text: string): string {
  return text.length > 200 ? text.slice(0, 200) + '...' : text
}

// 调用 DeepSeek OpenAI 兼容接口，返回整理好的食材列表
function requestVisionRecognition(base64Image: string): Promise<Ingredient[]> {
  return new Promise((resolve, reject) => {
    // 请求发起日志：只记录接口地址、模型和图片大小，绝不打印 API Key
    logInfo('AI_RECOGNIZE_REQUEST_START', {
      url: API_URL,
      model: MODEL_NAME,
      imageKB: Math.round(base64Image.length / 1024),
      timeout: 60000,
    })

    wx.request({
      url: API_URL,
      method: 'POST',
      // 高像素照片或弱网环境上传较慢，把超时放宽到 60 秒，避免过早失败
      timeout: 60000,
      header: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${DEEPSEEK_API_KEY}`,
      },
      data: {
        model: MODEL_NAME,
        temperature: 0.1, // 降低随机性，让识别结果更稳定
        // 关闭深度思考模式：单据识图只需要快速给出结果，避免默认思考导致超时
        thinking: { type: 'disabled' },
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'image_url',
                image_url: { url: base64Image },
              },
              {
                type: 'text',
                text: RECOGNIZE_PROMPT,
              },
            ],
          },
        ],
      },
      success: (res) => {
        // 无论成功失败，都记录接口实际返回的 HTTP 状态码
        logInfo('AI_RECOGNIZE_RESPONSE', { statusCode: res.statusCode })

        // 非 2xx 状态码：Key 无效、额度不足等都归到这里处理
        if (res.statusCode < 200 || res.statusCode >= 300) {
          console.error(
            '视觉 API 请求失败，状态码：',
            res.statusCode,
            '响应内容：',
            res.data
          )

          // 优先使用服务端返回的错误说明，拿不到再退回 HTTP 状态码
          const apiErrMsg = extractApiErrorMessage(res.data)
          reject(
            createRecognizeError(getHttpErrorMessage(res.statusCode), {
              step: '请求接口',
              statusCode: res.statusCode,
              errMsg: apiErrMsg !== '' ? apiErrMsg : 'HTTP ' + res.statusCode,
              data: res.data,
            })
          )
          return
        }

        // 有些错误会以 HTTP 200 + error 字段返回，这里也一并处理
        if (res.data && typeof res.data === 'object') {
          const apiError = res.data as { error?: { message?: unknown } }
          if (apiError.error && apiError.error.message) {
            console.error('视觉 API 返回业务错误：', res.data)
            const apiErrMsg = String(apiError.error.message)
            reject(
              createRecognizeError('识别接口返回错误：' + apiErrMsg, {
                step: '请求接口',
                statusCode: res.statusCode,
                errMsg: apiErrMsg,
                data: res.data,
              })
            )
            return
          }
        }

        try {
          const content = extractMessageContent(res.data)
          resolve(parseIngredientsFromContent(content))
        } catch (error) {
          // 解析失败时把完整响应和原始错误都打印出来，方便排查
          console.error('解析视觉模型返回内容失败，完整响应：', res.data, error)

          let message = 'AI 返回的内容无法解析，请重试或换一张更清晰的照片'
          if (error instanceof SyntaxError) {
            message = 'AI 返回的内容不是合法 JSON，请重试或换一张更清晰的照片'
          } else if (error instanceof Error) {
            message = error.message
          }

          reject(
            createRecognizeError(message, {
              step: '解析结果',
              statusCode: res.statusCode,
              errMsg: error instanceof Error ? error.message : String(error),
              data: res.data,
            })
          )
        }
      },
      fail: (error) => {
        console.error('视觉 API 网络请求失败：', error)

        // 完整保留微信返回的 errMsg（例如 request:fail timeout）
        const errMsg = error && error.errMsg ? error.errMsg : 'request:fail'
        const message =
          errMsg.indexOf('timeout') !== -1
            ? '请求超时，请检查网络后重试；图片过大时也可能超时'
            : '网络请求失败，请检查网络连接后重试'

        reject(
          createRecognizeError(message, {
            step: '请求接口',
            statusCode: '无',
            errMsg: errMsg,
            data: error,
          })
        )
      },
    })
  })
}

// ===== 识别等待进度：三步提示条 + 已等待秒数 =====
// 定时器统一放在模块作用域，页面卸载或开始新识别时一次清干净，避免越积越多
let elapsedTimer: number | null = null
let stepTimers: number[] = []

// 延迟执行一个识别进度小任务；执行完自动从登记表里移除
function delayStep(callback: () => void, delay: number): void {
  const timer = setTimeout(() => {
    stepTimers = stepTimers.filter((id) => id !== timer)
    callback()
  }, delay)
  stepTimers.push(timer)
}

// 清理所有与识别相关的定时器（计时器和进度延时任务都在这里）
function clearRecognizeTimers(): void {
  if (elapsedTimer !== null) {
    clearInterval(elapsedTimer)
    elapsedTimer = null
  }
  stepTimers.forEach((id) => clearTimeout(id))
  stepTimers = []
}

Component({
  data: {
    // 用户选择的进货单图片路径
    imagePath: '',
    // 是否正在识别（本地模拟或真实 API 调用）
    recognizing: false,
    // 本次图片是否已经识别成功（用来区分“识别失败”和“结果被用户删光”）
    recognizeDone: false,
    // 识别进度：1 压缩图片，2 DeepSeek 视觉解析中，3 生成核对清单
    recognizeStep: 1,
    // 已等待秒数，保留一位小数，例如“2.4”
    recognizeElapsed: '0.0',
    // 识别出的食材列表，初始为空
    ingredients: [] as Ingredient[],
    // 整张单据的合计金额
    totalAmount: 0,
    // 是否还有待人工复核的记录（名称、数量或单价没填全时不允许入库）
    hasUnclear: false,
    // 本次识别结果是否已经入库（避免重复提交）
    stocked: false,
    // 本地缓存里的入库记录
    historyRecords: [] as StockRecord[],
    // 当前结果是否来自本地模拟数据（控制底部说明文字）
    usingMock: true,
    // 实时库存列表：低于安全线的食材已经排在前面，页面直接渲染
    inventoryItems: [] as InventoryStatusItem[],
    // 库存预警栏是否展开
    inventoryOpen: true,
    // 低于安全线的食材数量，显示在折叠栏标题上
    lowCount: 0,
    // 今日入库笔数：顶部「后厨数字中枢」卡片展示
    todayBatches: 0,
    // 今日采购总额（已格式化，去掉多余的 .00），同样展示在顶部卡片
    todayAmountText: '0',
  },

  // 页面（组件）挂载时，从本地缓存读取历史入库记录和库存台账
  lifetimes: {
    attached() {
      const saved = wx.getStorageSync(STORAGE_KEY)
      // 缓存里可能没有数据，只有确实是数组时才回显，否则当作空记录
      const historyRecords: StockRecord[] = Array.isArray(saved) ? saved : []
      const stats = computeTodayStats(historyRecords)

      this.setData({
        historyRecords,
        todayBatches: stats.todayBatches,
        todayAmountText: stats.todayAmountText,
      })

      this.refreshInventory()
    },

    // 页面销毁时清掉识别定时器，避免页面已经关了还在 setData
    detached() {
      clearRecognizeTimers()
    },
  },

  pageLifetimes: {
    // 从「炒菜机台」切回首页时刷新库存，保证两个页面的数据是同一份台账
    show() {
      this.refreshInventory()
    },
  },

  methods: {
    // 右上角转发：让同事也能快速打开智能入库页面
    onShareAppMessage() {
      return {
        title: '后厨智能入库助手：拍照识别进货单，自动同步库存',
        path: '/pages/index/index',
      }
    },

    // 主按钮「拍照 / 上传进货单」：拍照和相册两个入口都保留
    chooseReceipt() {
      this.pickReceipt(['album', 'camera'])
    },

    // 次级按钮「📷 识图」：直接从相册挑一张已经拍好的单据，少点一步
    chooseFromAlbum() {
      this.pickReceipt(['album'])
    },

    // 选图 + 识别的公共流程
    // sourceTypes 决定入口：主按钮传“相册 + 拍照”，识图小按钮只传“相册”
    pickReceipt(sourceTypes: Array<'album' | 'camera'>) {
      // 上一张还在识别时先拦住，避免同时发出多个请求
      if (this.data.recognizing) {
        wx.showToast({
          title: '正在识别中，请稍候',
          icon: 'none',
        })
        return
      }

      wx.chooseMedia({
        count: 1, // 只选 1 张进货单
        mediaType: ['image'],
        sourceType: sourceTypes,
        success: (res) => {
          const selectedFile = res.tempFiles[0]
          const imagePath = selectedFile.tempFilePath

          // 选图成功：记录图片大小，真机排查时能判断是不是原图过大
          logInfo('AI_RECOGNIZE_CHOOSE_OK', {
            sizeKB: Math.round(selectedFile.size / 1024),
          })

          // 先展示图片，并清空上一次的识别结果、金额和入库状态
          this.setData({
            imagePath: imagePath,
            ingredients: [],
            recognizing: false,
            recognizeDone: false,
            totalAmount: 0,
            hasUnclear: false,
            stocked: false,
          })

          // 没有配置 API Key：弹窗说明后继续使用原来的本地模拟流程
          if (!isApiKeyConfigured()) {
            wx.showModal({
              title: '演示模式',
              content: '未配置 API Key，当前使用模拟数据演示',
              showCancel: false,
              confirmText: '继续演示',
              // 等用户点掉弹窗再开始，三步进度条才不会被弹窗挡住
              success: () => {
                this.runMockRecognition()
              },
            })
            return
          }

          // 已配置真实 Key：压缩图片后调用视觉大模型
          this.recognizeWithApi(imagePath)
        },
      })
    },

    // ===== 识别等待体验：三步进度条 + 已等待秒数 =====

    // 开始识别：进度条回到第 1 步，并启动“已等待 x.xs”计时
    startRecognizeProgress() {
      clearRecognizeTimers()
      const startTime = Date.now()
      this.setData({ recognizeStep: 1, recognizeElapsed: '0.0' })

      // 每 0.1 秒刷新一次等待秒数，让用户知道程序一直在干活
      elapsedTimer = setInterval(() => {
        const seconds = ((Date.now() - startTime) / 1000).toFixed(1)
        this.setData({ recognizeElapsed: seconds })
      }, 100)
    },

    // 结束识别：清掉计时并收起等待卡片（成功和失败都走这里）
    stopRecognizeProgress() {
      clearRecognizeTimers()
      this.setData({ recognizing: false })
    },

    // 本地模拟识别：按真实节奏走完三步进度，再载入 Mock 数据
    runMockRecognition() {
      this.setData({
        recognizing: true,
        usingMock: true,
      })
      this.startRecognizeProgress()

      // 模拟三个真实阶段：压缩图片 -> 视觉解析 -> 生成核对清单
      delayStep(() => this.setData({ recognizeStep: 2 }), 300)
      delayStep(() => this.setData({ recognizeStep: 3 }), 700)
      delayStep(() => {
        clearRecognizeTimers()

        // 拷贝一份 Mock 数据，避免用户修改后污染模块里的常量
        const ingredients = MOCK_INGREDIENTS.map((item) => ({ ...item }))
        const summary = recalcIngredients(ingredients)

        this.setData({
          recognizing: false,
          recognizeDone: true,
          ingredients: ingredients,
          totalAmount: summary.totalAmount,
          hasUnclear: summary.hasUnclear,
        })
      }, 1000)
    },

    // 真实识别流程：压缩图片 -> 转 Base64 -> 请求视觉 API -> 渲染结果
    async recognizeWithApi(originalPath: string) {
      this.setData({
        recognizing: true,
        usingMock: false,
      })
      this.startRecognizeProgress()

      // 记录当前进行到哪一步：中途出现没包装过的异常时，用它兜底
      let step: RecognizeStep = '压缩图片'

      try {
        // 断网前置检测：没有网络时立刻弹窗提示，连图片压缩都不做
        const networkReady = await ensureNetworkAvailable()
        if (!networkReady) {
          this.stopRecognizeProgress()
          return
        }

        // 第 1 步：压缩图片（进度条开始时就停在这一步）
        // 个别机型压缩失败时，compressImage 内部会自动改用原图，识别流程不会中断
        const compressedPath = await compressImage(originalPath)
        logInfo('AI_RECOGNIZE_COMPRESS_RESULT', {
          // 压缩失败降级时，读到的仍是原图路径
          usedOriginal: compressedPath === originalPath,
        })

        // 第 2 步：读取图片并交给 DeepSeek 视觉解析
        step = '读取图片'
        this.setData({ recognizeStep: 2 })
        const base64Image = await readImageAsBase64(compressedPath)
        logInfo('AI_RECOGNIZE_READ_OK', {
          base64KB: Math.round(base64Image.length / 1024),
        })

        step = '请求接口'
        const ingredients = await requestVisionRecognition(base64Image)

        logInfo('AI_RECOGNIZE_SUCCESS', { count: ingredients.length })

        // 第 3 步：生成可编辑的核对清单
        // 停留 300 毫秒让用户看到第 3 步完成，再收起进度条
        this.setData({ recognizeStep: 3 })
        const summary = recalcIngredients(ingredients)

        delayStep(() => {
          clearRecognizeTimers()
          this.setData({
            recognizing: false,
            recognizeDone: true,
            ingredients: ingredients,
            totalAmount: summary.totalAmount,
            hasUnclear: summary.hasUnclear,
          })
        }, 300)
      } catch (error) {
        // 控制台保留完整错误信息，页面用中文弹窗告诉用户发生了什么
        console.error('进货单识别失败：', error)
        this.stopRecognizeProgress()

        const detail = getRecognizeDetail(error, step)
        const message =
          error instanceof Error ? error.message : '识别失败，请稍后重试'

        // 把真实错误写入微信实时日志：后台可按 AI_RECOGNIZE_FAIL 搜索
        logError('AI_RECOGNIZE_FAIL', {
          step: detail.step,
          statusCode: detail.statusCode,
          errMsg: detail.errMsg,
          data: detail.data,
        })

        // 弹窗不只要告诉用户失败，还要方便测试者直接截图反馈真实原因
        const detailLine =
          '[阶段: ' +
          detail.step +
          '] 状态码:' +
          detail.statusCode +
          ' 详情:' +
          shortenForModal(detail.errMsg)

        wx.showModal({
          title: '识别失败',
          content: message + '\n\n' + detailLine,
          showCancel: false,
          confirmText: '知道了',
          confirmColor: '#fa5151',
        })
      }
    },

    // 用户修改食材名称：允许边输入边回显，名称是否为空在重算时统一检查
    onNameInput(e: WechatMiniprogram.Input) {
      const id = Number(e.currentTarget.dataset.id)

      // 先拷贝一份列表再修改，避免直接改动 data 里的原数组
      const ingredients = this.data.ingredients.map((item) => ({ ...item }))
      const target = ingredients.find((item) => item.id === id)
      if (!target) {
        return
      }

      target.name = e.detail.value

      // 名称改了以后重新匹配品类，徽章颜色会跟着一起变
      const category = getCategory(target.name)
      target.categoryName = category.categoryName
      target.categoryClass = category.categoryClass
      target.categoryIcon = category.categoryIcon

      this.setData(buildIngredientData(ingredients))
    },

    // 用户修改数量：合法时实时重算这一条小计和整单合计
    onQuantityInput(e: WechatMiniprogram.Input) {
      const id = Number(e.currentTarget.dataset.id)
      const inputText = e.detail.value

      const ingredients = this.data.ingredients.map((item) => ({ ...item }))
      const target = ingredients.find((item) => item.id === id)
      if (!target) {
        return
      }

      target.quantityInput = inputText
      const quantity = Number(inputText)

      // 输入为空或不是正数时先记为 0，小计会显示“待补充数量”
      target.quantity =
        inputText !== '' && !isNaN(quantity) && quantity > 0 ? quantity : 0

      this.setData(buildIngredientData(ingredients))
    },

    // 用户修改单价：现在所有食材都能改，不再局限于标红的记录
    onPriceInput(e: WechatMiniprogram.Input) {
      const id = Number(e.currentTarget.dataset.id)
      const inputText = e.detail.value

      const ingredients = this.data.ingredients.map((item) => ({ ...item }))
      const target = ingredients.find((item) => item.id === id)
      if (!target) {
        return
      }

      target.unitPriceInput = inputText
      const price = Number(inputText)

      // 输入合法时立刻更新单价；否则保持 null，等用户继续补全
      // 单价按用户输入的原始值保存，只有小计和合计保留两位小数
      target.unitPrice =
        inputText !== '' && !isNaN(price) && price > 0 ? price : null

      this.setData(buildIngredientData(ingredients))
    },

    // 点击食材卡片右上角的「×」：删除前先确认，防止误触
    onDeleteIngredient(e: WechatMiniprogram.TouchEvent) {
      if (this.data.stocked) {
        return // 已经入库的清单保持只读，避免和库存记录对不上
      }

      const id = Number(e.currentTarget.dataset.id)
      const target = this.data.ingredients.find((item) => item.id === id)
      if (!target) {
        return
      }

      wx.showModal({
        title: '删除食材',
        content: '确定删除「' + (target.name || '未命名食材') + '」这一条吗？',
        confirmText: '删除',
        confirmColor: '#fa5151',
        success: (res) => {
          if (!res.confirm) {
            return
          }

          const ingredients = this.data.ingredients.filter(
            (item) => item.id !== id
          )
          this.setData(buildIngredientData(ingredients))
        },
      })
    },

    // 点击「+ 手动补录一条」：AI 漏认某行手写字时，人工补一条
    onAddIngredient() {
      if (this.data.stocked) {
        return
      }

      const ingredients = this.data.ingredients.map((item) => ({ ...item }))

      // 新编号取现有最大编号 + 1，避免和删掉的记录编号重复
      let nextId = 1
      ingredients.forEach((item) => {
        if (item.id >= nextId) {
          nextId = item.id + 1
        }
      })

      ingredients.push({
        id: nextId,
        name: '',
        quantity: 0,
        unit: '斤', // 补录默认按“斤”，是进货单里最常见的单位
        unitPrice: null,
        totalPrice: null,
        priceUnclear: true,
        requiresReview: true,
        quantityInput: '',
        unitPriceInput: '',
        subtotalText: '待复核对账',
        // 空名称先归入「其他」，用户输入名称后徽章会自动更新
        ...getCategory(''),
      })

      this.setData(buildIngredientData(ingredients))

      // 新记录在列表最下方，提示一下让用户知道添加成功了
      wx.showToast({
        title: '已添加一条，请补全',
        icon: 'none',
      })
    },

    // 点击「确认无误并入库」：关键操作先让用户二次确认
    confirmStock() {
      // 还有名称、数量或单价没填完整时，先提醒用户补全
      if (this.data.hasUnclear) {
        wx.showToast({
          title: '请先补全需复核的食材信息',
          icon: 'none',
        })
        return
      }

      const count = this.data.ingredients.length
      const total = this.data.totalAmount

      wx.showModal({
        title: '确认入库',
        content: `共 ${count} 条食材，合计 ¥${total}，确认无误并入库吗？`,
        confirmText: '确认入库',
        confirmColor: '#07c160',
        success: (res) => {
          // 用户点击“确认入库”后才真正执行入库
          if (res.confirm) {
            const now = new Date()

            // 按食材品类把小计金额汇总起来，经营看板可以直接画采购支出占比
            const categoryAmounts: Record<string, number> = {}
            this.data.ingredients.forEach((item) => {
              if (item.totalPrice === null || item.totalPrice <= 0) {
                return
              }
              const categoryName = item.categoryName || '其他'
              categoryAmounts[categoryName] = roundTo2(
                (categoryAmounts[categoryName] || 0) + item.totalPrice
              )
            })

            const record: StockRecord = {
              id: now.getTime(),
              time: formatTime(now),
              count,
              totalAmount: total,
              categoryAmounts: categoryAmounts,
            }

            // 最新的记录放在最前面，最多保留 10 条，避免缓存无限增长
            const historyRecords = [record, ...this.data.historyRecords].slice(0, 10)

            // 写入本地缓存：刷新或重新进入小程序后依然能看到
            wx.setStorageSync(STORAGE_KEY, historyRecords)

            // 同步更新统一库存台账：先把识别出的食材换算成克 / 毫升，
            // 整理成标准入库清单后一次性累加，页面和炒菜机台共用同一份库存
            const stockItems: IngredientConsumption[] = this.data.ingredients.map(
              (item) => {
                const stock = convertToStockUnit(item.quantity, item.unit)
                return { name: item.name, amount: stock.amount, unit: stock.unit }
              }
            )
            addStock(stockItems)

            this.setData({
              historyRecords,
              stocked: true,
            })

            // 重新读取库存，让预警栏和顶部“今日入库”统计立刻刷新
            this.refreshInventory()

            // 入库成功：轻震动反馈，后厨人员不用一直盯着屏幕确认
            vibrateShortMedium()

            wx.showToast({
              title: '入库成功',
              icon: 'success',
            })
          }
        },
      })
    },

    // 点击「清空记录」：删除缓存前同样先让用户确认
    clearHistory() {
      wx.showModal({
        title: '清空记录',
        content: '确定要清空所有本地入库记录吗？',
        confirmText: '清空',
        confirmColor: '#fa5151',
        success: (res) => {
          if (res.confirm) {
            wx.removeStorageSync(STORAGE_KEY)
            this.setData({
              historyRecords: [],
              todayBatches: 0,
              todayAmountText: '0',
            })
            wx.showToast({
              title: '已清空',
              icon: 'success',
            })
          }
        },
      })
    },

    // 从本地缓存重新读取库存，并同步顶部卡片的今日统计
    refreshInventory() {
      const inventoryItems = getInventoryStatus()
      const lowCount = inventoryItems.filter((item) => item.low).length
      const stats = computeTodayStats(this.data.historyRecords)

      this.setData({
        inventoryItems,
        lowCount,
        todayBatches: stats.todayBatches,
        todayAmountText: stats.todayAmountText,
      })
    },

    // 展开 / 收起「实时库存与缺货预警」折叠栏
    toggleInventory() {
      this.setData({
        inventoryOpen: !this.data.inventoryOpen,
      })
    },

    // 复制实时库存文本，方便直接发给采购同事
    copyInventory() {
      if (this.data.inventoryItems.length === 0) {
        wx.showToast({
          title: '暂无库存数据',
          icon: 'none',
        })
        return
      }

      const lines = this.data.inventoryItems.map((item) => {
        const warning = item.low ? '（库存告急）' : ''
        return item.name + '：' + item.amount + item.unit + warning
      })

      copyText('【实时库存】\n' + lines.join('\n'))
    },

    // 点击「重置演示库存」：会覆盖当前库存，所以先弹窗确认
    resetInventoryTap() {
      wx.showModal({
        title: '重置演示库存',
        content: '确定把库存恢复为初始演示数据吗？',
        confirmText: '重置',
        confirmColor: '#fa5151',
        success: (res) => {
          if (res.confirm) {
            resetInventory()
            this.refreshInventory()
            wx.showToast({
              title: '已重置',
              icon: 'success',
            })
          }
        },
      })
    },

    // 点击库存行里的「校准」：弹窗输入实际盘点余量，直接覆盖本地库存
    calibrateStock(e: WechatMiniprogram.TouchEvent) {
      const dataset = e.currentTarget.dataset
      const name = String(dataset.name || '')
      const currentAmount = Number(dataset.amount)
      const unit = String(dataset.unit || 'g')
      if (name === '') {
        return
      }

      wx.showModal({
        // 标题里带上单位，预填的数字才知道是克还是毫升
        title: '盘点校准：' + name + '（' + unit + '）',
        // editable 模式下 content 会作为输入框默认值，预填当前库存方便直接修改
        content: String(currentAmount),
        editable: true,
        placeholderText: '请输入实际盘点余量（' + unit + '）',
        confirmText: '保存',
        confirmColor: '#07c160',
        success: (res) => {
          if (!res.confirm) {
            return
          }

          const text = (res.content || '').trim()
          const amount = Number(text)

          // 盘点结果必须是非负数字；0 表示已经用完，也要允许
          if (text === '' || isNaN(amount) || amount < 0) {
            wx.showToast({
              title: '请输入正确的盘点数量',
              icon: 'none',
            })
            return
          }

          setStockAmount(name, amount)

          // 立即重新读取库存：余量变化后，缺货预警和排序会马上刷新
          this.refreshInventory()

          // 把校准前后数量写进实时日志，盘点出错时方便追溯
          logInfo('INVENTORY_CALIBRATE', {
            name: name,
            before: currentAmount,
            after: amount,
            unit: unit,
          })

          wx.showToast({
            title: '已校准',
            icon: 'success',
          })
        },
      })
    },
  },
})
