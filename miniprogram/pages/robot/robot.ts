// robot.ts
// 炒菜机器人协作看板：点选标准数字菜谱 -> 人工安全确认 -> 本地模拟炒制过程
// 说明：暂未接入真实设备，锅温与进度都用本地定时器模拟
// 新增：工业遥测仪表 / Canvas 锅温曲线 / 机电四项自检 / 工艺时间轴 / 多道菜连续排产
// 新增：AI 菜谱数字化翻译官，把大厨口语或手写菜谱照片转换成标准 JSON 菜谱，并自动做安全红线校验

import { DEEPSEEK_API_KEY, API_URL, MODEL_NAME } from '../../config.local'
import { compressImage, readImageAsBase64 } from '../../utils/image'
import { logInfo, logWarn, logError } from '../../utils/logger'
import { ensureNetworkAvailable } from '../../utils/network'
import {
  copyText,
  setKeepScreenOn,
  vibrateLong,
  vibrateShortMedium,
} from '../../utils/native'
import {
  deductStock,
  getInventoryStatus,
  resetInventory,
  IngredientConsumption,
  InventoryStatusItem,
} from '../../utils/inventory'

// 设备安全红线（机器专业核心指标）：任何一步的参数都不允许超过这些值
const SAFETY_LIMIT_POWER = 3500 // 功率上限（W）
const SAFETY_LIMIT_TEMP = 240   // 锅体安全温度上限（℃）：模拟设备的保护阈值，温度不允许超过它
const SAFETY_LIMIT_SALT = 30    // 单步盐量上限（g）

// 本地缓存中保存 AI 菜谱用的键名
const CUSTOM_RECIPE_KEY = 'custom_recipes'

// 本地缓存中保存当前绑定机台编号用的键名
const DEVICE_CODE_KEY = 'robot_device_code'

// 本地缓存中保存炒菜机出锅记录用的键名：经营看板据此统计出锅份数与运行次数
const COOK_RECORD_KEY = 'ROBOT_COOK_RECORDS'

// config.local.ts 里的默认占位符：Key 和它一样就说明还没配置真实密钥
const API_KEY_PLACEHOLDER = 'sk-请在此替换为你的DeepSeek密钥'

// 「一键填入示例口语」使用的演示文本
const AI_EXAMPLE_TEXT = '热锅倒油炒鸡蛋，放番茄和一勺盐、半勺糖，大火炒1分钟出锅'

// 一道菜每一步的参数：展示在菜谱卡片里，也会原样写进标准 JSON
interface StepParam {
  power: number   // 本步火力（W）
  temp: number    // 本步目标温度（℃）
  seconds: number // 本步真实时长（s）
  salt: number    // 本步加盐（g）
  oil: number     // 本步用油（g 或 ml，AI 菜谱为 ml）
}

// 标准数字菜谱的类型定义：与后端、炒菜机约定的标准 JSON 结构
interface Recipe {
  id: number          // 菜谱编号
  name: string        // 菜名
  emoji: string       // 列表里显示的小图标，直接用 emoji 避免引用本地图片
  desc: string        // 一句话介绍
  power: number       // 火力功率（W）
  targetTemp: number  // 目标温度（℃）
  totalSeconds: number // 模拟炒制总时长（s）：每 1 秒推进一步
  saltGrams: number   // 盐（g）
  oilGrams: number    // 油（g 或 ml）
  steps: string[]     // 按秒推进的步骤说明
  stepParams: StepParam[] // 每一步的完整参数，点击菜谱后逐个展示
  stepTemps: number[] // 每一步对应的模拟锅温（℃）
  jsonText: string    // 标准 JSON 菜谱文本，供页面预览
  consumptions: IngredientConsumption[] // 标准食材消耗清单：出锅时自动从库存扣减
  // 下面三个字段只有 AI 生成的菜谱才会用到
  isAi?: boolean          // 是否是 AI 生成的菜谱（用于列表里的 AI 小标签）
  displaySeconds?: number // 展示用的真实总时长（s）；模拟炒制仍按步骤数推进
  portionWeightG?: number // 份量（g）
}

// 定义菜谱时只需要填写原始字段，stepTemps 和 jsonText 由 buildRecipe 自动生成
interface RecipeInput {
  id: number
  name: string
  emoji: string
  desc: string
  power: number
  targetTemp: number
  totalSeconds: number
  saltGrams: number
  oilGrams: number
  steps: string[]
  stepParams: StepParam[]
  consumptions: IngredientConsumption[]
}

// AI 翻译出的标准菜谱：字段名与 DeepSeek 模型返回的 JSON 完全对应
interface AiStep {
  step: number          // 步骤序号，从 1 开始
  action: string        // 这一步做什么
  power_w: number       // 功率（W）
  target_temp_c: number // 目标温度（℃）
  duration_s: number    // 持续时长（s）
  salt_g: number        // 本步加入的盐（g）
  oil_ml: number        // 本步加入的油（ml）
}

interface AiRecipe {
  dish_name: string        // 菜名
  portion_weight_g: number // 份量（g）
  steps: AiStep[]          // 步骤数组
}

// 保存到本地缓存时，除了标准菜谱本身，再存一点列表展示用的信息
interface SavedAiRecipe {
  id: number       // 保存时的时间戳，作为菜谱编号
  emoji: string    // 列表图标
  desc: string     // 列表里的一句话介绍
  recipe: AiRecipe // 标准菜谱 JSON
}

// 炒菜机出锅记录：经营看板用它统计累计出锅份数、今日运行次数和菜品分布
interface CookRecord {
  id: number              // 出锅时间戳
  dateKey: string         // 日期键，例如 2026-12-11
  time: string            // 完整时间文本
  dishName: string        // 菜名
  source: 'single' | 'queue' // 单道炒制还是连续排产
}

// ===== 工业遥测：工艺时间轴上的一步 =====
interface TimelineStep {
  no: number                         // 步骤序号
  text: string                       // 步骤动作
  meta: string                       // 火力 / 目标温度 / 时长
  status: 'done' | 'active' | 'pending' // 已完成 / 执行中 / 待命
}

// ===== 多道菜连续排产：队列里的一道菜 =====
interface QueueItem {
  key: number                          // 队列内唯一编号，允许同一菜谱重复加入
  recipeId: number                     // 对应菜谱编号
  name: string                         // 菜名
  emoji: string                        // 列表图标
  status: 'waiting' | 'cooking' | 'done' // 待炒 / 锅中 / 已出锅
}

// 炒前机电四项自检的固定项目：按顺序依次点亮
const SELF_CHECK_ITEMS = [
  { no: '①', label: '红外测温传感器', result: '正常' },
  { no: '②', label: '电磁加热线圈', result: '就绪' },
  { no: '③', label: '行星搅拌电机', result: '就绪' },
  { no: '④', label: '自动投料阀', result: '锁定' },
]

// 把菜谱整理成标准 JSON 文本，保证页面预览的数据和设备实际使用的一致
function buildRecipe(input: RecipeInput): Recipe {
  // 真实总时长 = 每一步时长相加（模拟炒制仍按步骤数推进，每步 1 秒）
  const totalDurationS = input.stepParams.reduce((sum, step) => sum + step.seconds, 0)

  // 逐步整理成设备能直接执行的标准步骤数组
  const standardSteps = input.steps.map((action, index) => {
    const param = input.stepParams[index]
    return {
      step: index + 1,
      action: action,
      powerW: param.power,
      targetTempC: param.temp,
      durationS: param.seconds,
      saltG: param.salt,
      oilG: param.oil,
    }
  })

  const standardData = {
    recipeId: input.id,
    name: input.name,
    device: '1号智能炒菜机',
    power: input.power,
    targetTemp: input.targetTemp,
    totalDurationS: totalDurationS, // 真实烹饪总时长（s）
    simulateSeconds: input.steps.length, // 本地模拟每步 1 秒，约 6 秒完成
    seasoning: {
      saltGrams: input.saltGrams,
      oilGrams: input.oilGrams,
    },
    // 标准食材消耗清单也会写进 JSON，设备端可以据此做耗材预估
    ingredients: input.consumptions,
    safetyLimitTemp: SAFETY_LIMIT_TEMP,
    steps: standardSteps,
  }

  // 缩进 2 个空格，方便在页面的预览区里直接阅读
  return {
    ...input,
    stepTemps: input.stepParams.map((param) => param.temp),
    displaySeconds: totalDurationS,
    jsonText: JSON.stringify(standardData, null, 2),
  }
}

// 3 道标准数字菜谱（本地模拟数据）
const MOCK_RECIPES: Recipe[] = [
  buildRecipe({
    id: 1,
    name: '番茄炒蛋',
    emoji: '🍅',
    desc: '家常下饭菜，酸甜适口',
    power: 1800,
    targetTemp: 180,
    totalSeconds: 6,
    saltGrams: 5,
    oilGrams: 25,
    steps: [
      '预热锅体，锅温升至 60℃',
      '继续升温，准备下油',
      '倒入 25ml 食用油润锅',
      '下入蛋液快速翻炒',
      '加入番茄块与 5g 盐',
      '翻炒收汁，准备出锅',
    ],
    // 每一步的火力、温度、时长和油盐用量：盐合计 5g、油合计 25g
    stepParams: [
      { power: 1200, temp: 60, seconds: 20, salt: 0, oil: 0 },
      { power: 1600, temp: 110, seconds: 15, salt: 0, oil: 0 },
      { power: 1800, temp: 150, seconds: 10, salt: 0, oil: 25 },
      { power: 1800, temp: 180, seconds: 25, salt: 0, oil: 0 },
      { power: 1600, temp: 170, seconds: 30, salt: 5, oil: 0 },
      { power: 1800, temp: 180, seconds: 20, salt: 0, oil: 0 },
    ],
    // 标准食材消耗清单：出锅时按这份清单自动扣减库存
    consumptions: [
      { name: '番茄', amount: 200, unit: 'g' },
      { name: '鸡蛋', amount: 150, unit: 'g' },
      { name: '食用油', amount: 25, unit: 'ml' },
      { name: '食用盐', amount: 5, unit: 'g' },
    ],
  }),
  buildRecipe({
    id: 2,
    name: '宫保鸡丁',
    emoji: '🥜',
    desc: '川味经典，微辣鲜香',
    power: 2000,
    targetTemp: 200,
    totalSeconds: 6,
    saltGrams: 3,
    oilGrams: 20,
    steps: [
      '预热锅体，锅温升至 80℃',
      '大火升温，准备下油',
      '倒入 20g 食用油润锅',
      '下入鸡丁大火爆炒',
      '加入花生与干辣椒',
      '调味收汁，准备出锅',
    ],
    // 盐合计 3g、油合计 20g；第 6 步统一加盐调味
    stepParams: [
      { power: 1400, temp: 80, seconds: 20, salt: 0, oil: 0 },
      { power: 2000, temp: 140, seconds: 15, salt: 0, oil: 0 },
      { power: 2000, temp: 180, seconds: 10, salt: 0, oil: 20 },
      { power: 2000, temp: 200, seconds: 30, salt: 0, oil: 0 },
      { power: 1800, temp: 190, seconds: 20, salt: 0, oil: 0 },
      { power: 2000, temp: 200, seconds: 20, salt: 3, oil: 0 },
    ],
    consumptions: [
      { name: '鸡肉', amount: 200, unit: 'g' },
      { name: '花生', amount: 80, unit: 'g' },
      { name: '干辣椒', amount: 15, unit: 'g' },
      { name: '食用油', amount: 20, unit: 'ml' },
      { name: '食用盐', amount: 3, unit: 'g' },
    ],
  }),
  buildRecipe({
    id: 3,
    name: '青椒肉丝',
    emoji: '🫑',
    desc: '清爽快手，咸鲜下饭',
    power: 1900,
    targetTemp: 190,
    totalSeconds: 6,
    saltGrams: 3,
    oilGrams: 18,
    steps: [
      '预热锅体，锅温升至 70℃',
      '继续升温，准备下油',
      '倒入 18g 食用油润锅',
      '下入肉丝快速滑炒',
      '加入青椒丝与 3g 盐',
      '大火快炒，准备出锅',
    ],
    // 盐合计 3g、油合计 18g；盐分两次加入更均匀
    stepParams: [
      { power: 1300, temp: 70, seconds: 20, salt: 0, oil: 0 },
      { power: 1700, temp: 130, seconds: 15, salt: 0, oil: 0 },
      { power: 1900, temp: 170, seconds: 10, salt: 0, oil: 18 },
      { power: 1900, temp: 190, seconds: 25, salt: 0, oil: 0 },
      { power: 1700, temp: 185, seconds: 20, salt: 2, oil: 0 },
      { power: 1900, temp: 190, seconds: 15, salt: 1, oil: 0 },
    ],
    consumptions: [
      { name: '五花肉', amount: 200, unit: 'g' },
      { name: '青椒', amount: 150, unit: 'g' },
      { name: '食用油', amount: 18, unit: 'ml' },
      { name: '食用盐', amount: 3, unit: 'g' },
    ],
  }),
]

// ===== AI 菜谱数字化翻译官 =====

// 判断 API Key 是否已经配置：空字符串或仍是占位符都视为未配置
function isApiKeyConfigured(): boolean {
  const key = DEEPSEEK_API_KEY.trim()
  return key !== '' && key !== API_KEY_PLACEHOLDER
}

// 要求模型只输出标准 JSON 菜谱的提示词
const AI_RECIPE_PROMPT = `你是一名炒菜机器人的菜谱数字化工程师。请把大厨的口语描述或手写菜谱，翻译成炒菜机器人可执行的标准 JSON 菜谱。

要求：
1. 只输出一个 JSON 对象，不要输出任何解释、Markdown 代码块或多余文字。
2. JSON 必须包含以下字段：
- dish_name：菜名，字符串
- portion_weight_g：份量，数字，单位克
- steps：步骤数组。每一步包含：
  - step：步骤序号，从 1 开始
  - action：动作说明，字符串
  - power_w：功率，数字，单位瓦
  - target_temp_c：目标温度，数字，单位摄氏度
  - duration_s：持续时长，数字，单位秒
  - salt_g：本步加入的盐，数字，单位克；不加盐填 0
  - oil_ml：本步加入的油，数字，单位毫升；不加油填 0
3. 大厨描述里明确给出的功率、温度、盐量、时长，请原样保留，不要自行修改或做安全修正，安全红线由本地程序校验。
4. 没提到的参数请按家常炒菜习惯合理估算，不要编造不合理的高值。

示例输出：
{"dish_name":"番茄炒蛋","portion_weight_g":400,"steps":[{"step":1,"action":"热锅倒油","power_w":1800,"target_temp_c":160,"duration_s":30,"salt_g":0,"oil_ml":15}]}`

// 清理模型返回内容：用正则去掉可能包裹在外的 ```json 和 ``` 标记，并截取第一个 { 到最后一个 }
function cleanAiJsonText(content: string): string {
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

  // 有些模型会在 JSON 前后加说明文字，这里截取第一个 { 到最后一个 } 之间的内容
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start !== -1 && end > start) {
    text = text.slice(start, end + 1)
  }

  return text.trim()
}

// 把字段转成数字；不是合法数字时使用默认值
function toSafeNumber(value: unknown, defaultValue: number): number {
  if (typeof value === 'number') {
    return isNaN(value) ? defaultValue : value
  }

  const text = String(value === undefined || value === null ? '' : value).trim()
  if (text === '') {
    return defaultValue
  }

  const num = Number(text)
  if (!isNaN(num)) {
    return num
  }

  // 兼容模型返回“5000W”“300℃”“2g”这类带单位的字符串；
  // 必须把数字提取出来，否则危险数值会被当成 0，安全校验就会漏判
  const matched = text.match(/-?\d+(?:\.\d+)?/)
  if (!matched) {
    return defaultValue
  }

  const parsed = Number(matched[0])
  return isNaN(parsed) ? defaultValue : parsed
}

// 把模型返回的原始对象整理成 AiRecipe：补齐缺失字段，并保证步骤不为空
function normalizeAiRecipe(raw: unknown): AiRecipe {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('AI 返回的菜谱不是 JSON 对象，请重试')
  }

  const item = raw as Record<string, unknown>
  const dishName = String(item.dish_name === undefined ? '' : item.dish_name).trim()
  const rawSteps = Array.isArray(item.steps) ? item.steps : []

  if (rawSteps.length === 0) {
    throw new Error('AI 返回的菜谱里没有步骤，请重新生成')
  }

  const steps: AiStep[] = []
  rawSteps.forEach((rawStep) => {
    if (!rawStep || typeof rawStep !== 'object') {
      return // 跳过格式不正确的步骤
    }

    const step = rawStep as Record<string, unknown>
    const action = String(step.action === undefined ? '' : step.action).trim()
    // 序号统一按顺序重新编号，避免模型漏号或重号
    const stepNumber = steps.length + 1

    steps.push({
      step: stepNumber,
      action: action === '' ? `第 ${stepNumber} 步` : action,
      power_w: Math.max(0, toSafeNumber(step.power_w, 0)),
      target_temp_c: Math.max(0, toSafeNumber(step.target_temp_c, 0)),
      duration_s: Math.max(1, toSafeNumber(step.duration_s, 60)),
      salt_g: Math.max(0, toSafeNumber(step.salt_g, 0)),
      oil_ml: Math.max(0, toSafeNumber(step.oil_ml, 0)),
    })
  })

  if (steps.length === 0) {
    throw new Error('AI 返回的步骤格式不正确，请重新生成')
  }

  const portionWeight = toSafeNumber(item.portion_weight_g, 0)

  return {
    dish_name: dishName === '' ? 'AI 新菜谱' : dishName,
    portion_weight_g: portionWeight > 0 ? portionWeight : 400,
    steps: steps,
  }
}

// 安全红线校验：返回所有超标原因；空数组表示全部合格
function collectSafetyIssues(recipe: AiRecipe): string[] {
  const issues: string[] = []

  recipe.steps.forEach((step) => {
    if (step.power_w > SAFETY_LIMIT_POWER) {
      issues.push(
        `步骤 ${step.step}：功率 ${step.power_w} W 超过安全红线 ${SAFETY_LIMIT_POWER} W`
      )
    }
    if (step.target_temp_c > SAFETY_LIMIT_TEMP) {
      issues.push(
        `步骤 ${step.step}：目标温度 ${step.target_temp_c}℃ 超过安全红线 ${SAFETY_LIMIT_TEMP}℃`
      )
    }
    if (step.salt_g > SAFETY_LIMIT_SALT) {
      issues.push(
        `步骤 ${step.step}：单步盐量 ${step.salt_g} g 超过安全红线 ${SAFETY_LIMIT_SALT} g`
      )
    }
  })

  return issues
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

  throw new Error('AI 没有返回菜谱内容')
}

// 根据 HTTP 状态码给出易懂的错误说明
function getApiErrorMessage(statusCode: number): string {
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
  return 'AI 接口返回异常（HTTP ' + statusCode + '），请稍后重试'
}

// 调用 DeepSeek OpenAI 兼容接口，把口语描述或手写菜谱图片翻译成标准菜谱
function requestAiRecipe(userText: string, base64Image: string): Promise<AiRecipe> {
  return new Promise((resolve, reject) => {
    // content 是数组：可以同时放图片和文字，模型会一起参考
    const content: Array<Record<string, unknown>> = []

    if (base64Image !== '') {
      content.push({
        type: 'image_url',
        image_url: { url: base64Image },
      })
    }

    // 根据输入方式给模型一句开场白，再拼接固定的格式要求
    let intro = '请把下面的菜谱翻译成标准数字菜谱 JSON。'
    if (base64Image !== '' && userText !== '') {
      intro = '请结合图片中的手写菜谱和大厨的口语描述，翻译成标准数字菜谱 JSON。'
    } else if (base64Image !== '') {
      intro = '请识别图片中的手写菜谱，翻译成标准数字菜谱 JSON。'
    }

    let promptText = intro + '\n\n' + AI_RECIPE_PROMPT
    if (userText !== '') {
      promptText += '\n\n大厨的口语描述：' + userText
    }

    content.push({
      type: 'text',
      text: promptText,
    })

    // 请求发起日志：只记录输入方式和大小，绝不打印 API Key
    logInfo('AI_RECIPE_REQUEST_START', {
      hasImage: base64Image !== '',
      textLength: userText.length,
      imageKB: Math.round(base64Image.length / 1024),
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
        temperature: 0.2, // 降低随机性，让菜谱参数更稳定
        // 关闭深度思考模式：翻译菜谱只需要快速给出结构化结果，避免超时
        thinking: { type: 'disabled' },
        messages: [
          {
            role: 'user',
            content: content,
          },
        ],
      },
      success: (res) => {
        // 非 2xx 状态码：Key 无效、额度不足等都归到这里处理
        if (res.statusCode < 200 || res.statusCode >= 300) {
          console.error(
            'AI 菜谱接口请求失败，状态码：',
            res.statusCode,
            '响应内容：',
            res.data
          )
          reject(new Error(getApiErrorMessage(res.statusCode)))
          return
        }

        // 有些错误会以 HTTP 200 + error 字段返回，这里也一并处理
        if (res.data && typeof res.data === 'object') {
          const apiError = res.data as { error?: { message?: unknown } }
          if (apiError.error && apiError.error.message) {
            console.error('AI 菜谱接口返回业务错误：', res.data)
            reject(new Error('AI 接口返回错误：' + String(apiError.error.message)))
            return
          }
        }

        try {
          const contentText = extractMessageContent(res.data)
          const jsonText = cleanAiJsonText(contentText)
          const parsed: unknown = JSON.parse(jsonText)
          resolve(normalizeAiRecipe(parsed))
        } catch (error) {
          // 解析失败时把完整响应和原始错误都打印出来，方便排查
          console.error('解析 AI 菜谱返回内容失败，完整响应：', res.data, error)

          let message = 'AI 返回的内容无法解析，请重试'
          if (error instanceof SyntaxError) {
            message = 'AI 返回的内容不是合法 JSON，请重试'
          } else if (error instanceof Error) {
            message = error.message
          }
          reject(new Error(message))
        }
      },
      fail: (error) => {
        console.error('AI 菜谱接口网络请求失败：', error)
        if (error.errMsg && error.errMsg.indexOf('timeout') !== -1) {
          reject(new Error('请求超时，请检查网络后重试；图片过大时也可能超时'))
          return
        }
        reject(new Error('网络请求失败，请检查网络连接后重试'))
      },
    })
  })
}

// 从文字里找第一个数字，用作模拟转换的参数；找不到返回 null
function findFirstNumber(text: string, pattern: RegExp): number | null {
  const result = text.match(pattern)
  if (!result) {
    return null
  }
  const num = Number(result[1])
  return isNaN(num) ? null : num
}

// 模拟 AI 转换：没有配置 API Key（或接口失败）时使用，保证演示不中断
// 会从大厨口语里识别“5000W、300度、50克盐”这类数字，方便现场演示安全红线拦截
function buildMockAiRecipe(userText: string): AiRecipe {
  const power = findFirstNumber(userText, /(\d{3,5})\s*(?:W|w|瓦)/)
  const temp = findFirstNumber(userText, /(\d{2,3})\s*(?:度|℃|°C|°c)/)
  let salt = findFirstNumber(userText, /([\d.]+)\s*(?:克|g|G)\s*盐/)
  if (salt === null) {
    // 也支持“盐 50 克”这种倒过来的写法
    salt = findFirstNumber(userText, /盐\s*([\d.]+)\s*(?:克|g|G)?/)
  }

  // 识别不到的参数用家常菜的安全默认值
  const mockPower = power === null ? 2000 : power
  const mockTemp = temp === null ? 180 : temp
  const mockSalt = salt === null ? 2 : salt

  let dishName = '大厨口述菜谱（模拟）'
  if (userText === '') {
    dishName = '手写菜谱（模拟）'
  } else if (userText.indexOf('番茄') !== -1 && userText.indexOf('蛋') !== -1) {
    dishName = '番茄炒蛋（模拟）'
  }

  return {
    dish_name: dishName,
    portion_weight_g: 400,
    steps: [
      {
        step: 1,
        action: '热锅并倒入食用油，预热锅体',
        power_w: 2000,
        target_temp_c: 160,
        duration_s: 20,
        salt_g: 0,
        oil_ml: 15,
      },
      {
        step: 2,
        action: '下入主料，按大厨描述的火力翻炒',
        power_w: mockPower,
        target_temp_c: mockTemp,
        duration_s: 60,
        salt_g: 0,
        oil_ml: 0,
      },
      {
        step: 3,
        action: '调味后翻炒收汁，准备出锅',
        power_w: 1500,
        target_temp_c: 150,
        duration_s: 40,
        salt_g: mockSalt,
        oil_ml: 0,
      },
    ],
  }
}

// 保留一位小数，避免盐、油累加出现 0.30000000000000004 这类浮点误差
function roundTo1(value: number): number {
  return Math.round(value * 10) / 10
}

// 把出锅时间整理成日期键和完整时间文本
function formatCookTime(date: Date): { dateKey: string; time: string } {
  const pad = (num: number): string => (num < 10 ? '0' + num : '' + num)
  const dateKey =
    date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
  const time =
    dateKey +
    ' ' +
    pad(date.getHours()) +
    ':' +
    pad(date.getMinutes()) +
    ':' +
    pad(date.getSeconds())

  return { dateKey, time }
}

// 一道菜真正出锅后追加一条本地记录；最多保留 200 条，避免缓存无限增长
function saveCookRecord(dishName: string, source: 'single' | 'queue'): void {
  const now = new Date()
  const timeInfo = formatCookTime(now)
  const record: CookRecord = {
    id: now.getTime(),
    dateKey: timeInfo.dateKey,
    time: timeInfo.time,
    dishName: dishName,
    source: source,
  }

  const saved = wx.getStorageSync(COOK_RECORD_KEY)
  const records = Array.isArray(saved) ? saved : []
  const nextRecords = [record, ...records].slice(0, 200)
  wx.setStorageSync(COOK_RECORD_KEY, nextRecords)
}

// 把本地缓存里的 AI 菜谱转换成页面列表使用的 Recipe 结构
function buildAiRecipeFromSaved(saved: SavedAiRecipe): Recipe {
  const steps = saved.recipe.steps
  const totalSalt = steps.reduce((sum, step) => sum + step.salt_g, 0)
  const totalOil = steps.reduce((sum, step) => sum + step.oil_ml, 0)
  const totalSeconds = steps.reduce((sum, step) => sum + step.duration_s, 0)

  // AI 菜谱里没有单独的主料清单，只能确定盐和油的耗材，出锅时按总量扣减
  const consumptions: IngredientConsumption[] = []
  if (totalOil > 0) {
    consumptions.push({ name: '食用油', amount: roundTo1(totalOil), unit: 'ml' })
  }
  if (totalSalt > 0) {
    consumptions.push({ name: '食用盐', amount: roundTo1(totalSalt), unit: 'g' })
  }

  return {
    id: saved.id,
    name: saved.recipe.dish_name,
    emoji: saved.emoji || '🤖',
    desc: saved.desc || 'AI 数字化菜谱',
    power: steps.reduce((max, step) => Math.max(max, step.power_w), 0),
    targetTemp: steps.reduce((max, step) => Math.max(max, step.target_temp_c), 0),
    // 模拟炒制每 1 秒推进一步，所以模拟总时长取步骤数；真实时长在 displaySeconds 里展示
    totalSeconds: steps.length,
    displaySeconds: totalSeconds,
    saltGrams: roundTo1(totalSalt),
    oilGrams: roundTo1(totalOil),
    steps: steps.map((step) => step.action),
    // AI 菜谱也整理成同样的逐步参数结构，列表卡片可以统一展示
    stepParams: steps.map((step) => ({
      power: step.power_w,
      temp: step.target_temp_c,
      seconds: step.duration_s,
      salt: step.salt_g,
      oil: step.oil_ml,
    })),
    stepTemps: steps.map((step) => step.target_temp_c),
    jsonText: JSON.stringify(saved.recipe, null, 2),
    consumptions: consumptions,
    isAi: true,
    portionWeightG: saved.recipe.portion_weight_g,
  }
}

// 检查本地缓存里的一条数据是不是完整的 AI 菜谱记录
function isSavedAiRecipe(value: unknown): value is SavedAiRecipe {
  if (!value || typeof value !== 'object') {
    return false
  }
  const item = value as SavedAiRecipe
  if (typeof item.id !== 'number') {
    return false
  }
  if (!item.recipe || typeof item.recipe !== 'object') {
    return false
  }
  if (typeof item.recipe.dish_name !== 'string') {
    return false
  }
  return Array.isArray(item.recipe.steps) && item.recipe.steps.length > 0
}

// 从本地缓存读取 AI 菜谱；格式不正确的记录直接跳过，避免页面崩溃
function loadSavedAiRecipes(): SavedAiRecipe[] {
  const saved = wx.getStorageSync(CUSTOM_RECIPE_KEY)
  if (!Array.isArray(saved)) {
    return []
  }

  const recipes: SavedAiRecipe[] = []
  saved.forEach((value) => {
    if (!isSavedAiRecipe(value)) {
      return
    }
    try {
      const recipe = normalizeAiRecipe(value.recipe)
      // 读取时再校验一次：即使本地缓存被手动改过，超限菜谱也不能进入可下发列表
      if (collectSafetyIssues(recipe).length > 0) {
        console.warn('本地 AI 菜谱存在安全红线超限，已跳过：', recipe.dish_name)
        return
      }
      recipes.push({
        id: value.id,
        emoji: value.emoji || '🤖',
        desc: value.desc || 'AI 数字化菜谱',
        recipe: recipe,
      })
    } catch (error) {
      console.warn('本地 AI 菜谱数据格式不正确，已跳过：', error)
    }
  })

  return recipes
}

// 炒制模拟定时器的编号；null 表示当前没有正在运行的定时器
let cookTimer: number | null = null

// 机电自检的延时任务：停机或切页时一次性清理，避免自检继续往下跑
let selfCheckTimers: number[] = []

// 连续排产两道菜之间的换锅延时任务
let queueNextTimer: number | null = null

// 队列节点编号；同一道菜谱多次加入队列时也能得到不同的 key
let queueKeySeed = 1

// Canvas 2D 的绘图上下文和画布尺寸（单位 px）
// 用 any 是因为不同基础库返回的 2D context 类型声明不完全一致
let chartCtx: any = null
let chartWidth = 0
let chartHeight = 0

// 锅温曲线最多保留最近 30 个采样点，防止长时间运行后数组无限变长
const CHART_MAX_POINTS = 30

Component({
  data: {
    // 标准菜谱列表
    recipes: MOCK_RECIPES,
    // 已选中的菜谱编号，0 表示还没选
    selectedId: 0,
    // 已选菜谱的名称，显示在底部操作区
    selectedName: '',
    // 当前展开参数预览的菜谱编号，0 表示全部收起
    expandedId: 0,
    // 是否展开「标准 JSON 菜谱数据」预览
    jsonOpen: false,
    // 是否正在模拟炒制
    cooking: false,
    // 设备状态：待机中 / 炒制中 / 已急停
    statusText: '待机中',
    // 当前绑定的机台编号，扫码切机后会更新
    deviceCode: '1号',
    // 模拟锅温，初始为室温 26℃
    potTemp: 26,
    // 安全上限，直接展示在设备卡片上
    safetyLimit: SAFETY_LIMIT_TEMP,
    // 锅温占安全上限的百分比，用于温度条
    tempPercent: Math.round((26 / SAFETY_LIMIT_TEMP) * 100),
    // 炒制进度百分比（0-100）
    progress: 0,
    // 当前步骤说明
    currentStep: '等待下发菜谱',
    // 当前锅里的菜名
    currentDishName: '',

    // ===== 工业遥测仪表 =====
    // 当前步骤的目标温度（右侧显示温差）
    targetTemp: 180,
    // 目标温度减当前锅温；大于 0 表示还在升温，≤0 表示已达标
    tempDiff: 154,
    // 当前加热功率（W）和行星搅拌转速（rpm）
    heatingPower: 0,
    stirRpm: 0,
    // 页面滚动锚点：启动炒制后自动滚回遥测区，保证能看到自检动画
    scrollTarget: '',
    // 曲线上的目标温度红色虚线，以及本次曲线的时间跨度（秒）
    chartTargetTemp: 180,
    chartSpanSeconds: 10,
    // 每秒追加一个温度采样点，供 Canvas 绘制曲线
    tempSamples: [26] as number[],

    // ===== 炒前机电四项自检 =====
    selfChecking: false,
    selfCheckVisible: false,
    selfCheckPassed: false,
    selfCheckStep: 0,
    selfCheckItems: SELF_CHECK_ITEMS,

    // ===== 工艺步骤时间轴 =====
    timelineSteps: [] as TimelineStep[],

    // ===== 多道菜连续排产队列 =====
    queue: [] as QueueItem[],
    queueRunning: false,
    queueDoneCount: 0,
    activeQueueKey: 0,
    queueAnnouncement: '',
    queueBatchNames: [] as string[],

    // ===== 实时库存与缺货预警相关状态 =====
    // 库存列表：低于安全线的食材已经排在前面
    inventoryItems: [] as InventoryStatusItem[],
    // 库存预警栏是否展开
    inventoryOpen: true,
    // 低于安全线的食材数量
    lowCount: 0,

    // ===== AI 菜谱数字化翻译官相关状态 =====
    // 是否展开 AI 生成面板
    aiPanelOpen: false,
    // 大厨口语输入的文本
    aiText: '',
    // 手写菜谱照片路径；空字符串表示没选图
    aiImagePath: '',
    // 是否正在调用 AI（或模拟转换）
    aiLoading: false,
    // AI 翻译出的标准菜谱；null 表示还没有结果
    aiResult: null as AiRecipe | null,
    // 结果 JSON 文本，方便直接展示
    aiJsonText: '',
    // 安全红线超标原因列表；空数组表示全部合格
    aiSafetyIssues: [] as string[],
    // 是否通过安全校验（控制绿色标签和保存按钮）
    aiSafe: false,
    // 本次结果是否来自内置模拟数据（控制提示文案）
    aiUsingMock: false,
    // 三条安全红线，放到 data 里方便 WXML 直接比较和展示
    limitPower: SAFETY_LIMIT_POWER,
    limitTemp: SAFETY_LIMIT_TEMP,
    limitSalt: SAFETY_LIMIT_SALT,
  },

  lifetimes: {
    // 页面挂载时读取本地保存的 AI 菜谱，刷新或重新进入小程序后依然能看到
    attached() {
      const savedRecipes = loadSavedAiRecipes()
      if (savedRecipes.length > 0) {
        const aiRecipes = savedRecipes.map(buildAiRecipeFromSaved)
        // AI 菜谱按保存时间倒序排在标准菜谱前面
        this.setData({ recipes: [...aiRecipes, ...MOCK_RECIPES] })
      }

      // 首次进入时同步一次库存台账
      this.refreshInventory()

      // 读取上次扫码绑定的机台编号，没有记录时保持默认的 1 号机
      const savedDeviceCode = wx.getStorageSync(DEVICE_CODE_KEY)
      if (typeof savedDeviceCode === 'string' && savedDeviceCode !== '') {
        this.setData({ deviceCode: savedDeviceCode })
      }
    },

    // Canvas 节点渲染完成后初始化 2D 画布，之后每秒重绘温度曲线
    ready() {
      this.initTempChart()
    },

    // 页面销毁时清理所有定时器，并恢复屏幕常亮设置
    detached() {
      this.clearCookTimer()
      this.clearSelfCheckTimers()
      this.clearQueueNextTimer()
      setKeepScreenOn(false)
      chartCtx = null
      chartWidth = 0
      chartHeight = 0
    },
  },

  pageLifetimes: {
    // 从「智能入库」切回炒菜机台时刷新库存，保证能看到首页刚累加的数量
    show() {
      this.refreshInventory()

      // 页面切回来时重绘画布，避免 Canvas 在后台被回收后显示空白
      if (chartCtx === null) {
        this.initTempChart()
      } else {
        this.drawTempChart()
      }
    },

    // 切换到「智能入库」等页面时自动安全停机，避免在看不见的页面继续模拟炒制
    hide() {
      if (this.data.cooking || this.data.selfChecking || this.data.queueRunning) {
        this.stopCooking('待机中', '已切换页面，炒制与排产任务自动停止')
        this.setData({
          queueAnnouncement: '已切换页面，排产任务已暂停，可重新启动',
        })
      }
    },
  },

  methods: {
    // 右上角转发：把炒菜机台分享给同事
    onShareAppMessage() {
      return {
        title: '炒菜机协作看板：标准数字菜谱一键下发',
        path: '/pages/robot/robot',
      }
    },

    // 设备是否正在执行关键动作：自检 / 炒制 / 连续排产
    // 这三段时间里不允许换菜谱、扫码切机或修改队列
    isDeviceBusy(): boolean {
      return this.data.cooking || this.data.selfChecking || this.data.queueRunning
    },

    // 启动后把 scroll-view 滚回顶部遥测区，让自检动画和曲线始终在视野内
    scrollToTelemetry() {
      // 先把锚点清空，再设置目标，保证连续两次启动也能重新触发滚动
      this.setData({ scrollTarget: '' })
      setTimeout(() => {
        this.setData({ scrollTarget: 'telemetryTop' })
      }, 30)
    },

    // 初始化原生 Canvas 2D 画布
    initTempChart() {
      wx.createSelectorQuery()
        .in(this)
        .select('#tempChart')
        .fields({ node: true, size: true })
        .exec((res) => {
          const result = res as Array<{
            node?: WechatMiniprogram.Canvas
            width?: number
            height?: number
          }>
          const info = result[0]
          if (!info || !info.node || !info.width || !info.height) {
            return
          }

          const canvas = info.node
          const ctx = canvas.getContext('2d')
          const dpr = wx.getSystemInfoSync().pixelRatio || 2

          // 按设备像素比放大画布，曲线在高分屏上才不会发虚
          canvas.width = info.width * dpr
          canvas.height = info.height * dpr
          ctx.scale(dpr, dpr)

          chartCtx = ctx
          chartWidth = info.width
          chartHeight = info.height
          this.drawTempChart()
        })
    },

    // 绘制锅温遥测曲线：横向网格 + 目标温度红色虚线 + 翡翠绿实时曲线
    drawTempChart() {
      if (!chartCtx || chartWidth <= 0 || chartHeight <= 0) {
        return
      }

      const ctx = chartCtx
      const width = chartWidth
      const height = chartHeight
      const padding = { top: 18, right: 14, bottom: 22, left: 34 }
      const plotWidth = width - padding.left - padding.right
      const plotHeight = height - padding.top - padding.bottom
      const maxTemp = SAFETY_LIMIT_TEMP
      const span = Math.max(this.data.chartSpanSeconds, 1)
      const samples = this.data.tempSamples.slice(-(span + 1))
      const target = Math.min(Math.max(this.data.chartTargetTemp, 0), maxTemp)

      // 把温度 / 采样序号换算成画布坐标
      const toX = (index: number): number =>
        padding.left + (index / span) * plotWidth
      const toY = (temp: number): number =>
        padding.top +
        plotHeight -
        (Math.min(Math.max(temp, 0), maxTemp) / maxTemp) * plotHeight

      ctx.clearRect(0, 0, width, height)

      // 横向网格线和左侧温度刻度（0 / 60 / 120 / 180 / 240）
      ctx.font = '9px sans-serif'
      ctx.textAlign = 'left'
      ctx.textBaseline = 'middle'
      for (let i = 0; i <= 4; i++) {
        const temp = (maxTemp / 4) * i
        const y = toY(temp)
        ctx.beginPath()
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)'
        ctx.lineWidth = 1
        ctx.moveTo(padding.left, y)
        ctx.lineTo(width - padding.right, y)
        ctx.stroke()
        ctx.fillStyle = '#64748B'
        ctx.fillText(String(Math.round(temp)), 4, y)
      }

      // 纵向时间网格，让曲线节奏更容易读
      for (let i = 0; i <= 4; i++) {
        const x = padding.left + (plotWidth / 4) * i
        ctx.beginPath()
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)'
        ctx.moveTo(x, padding.top)
        ctx.lineTo(x, padding.top + plotHeight)
        ctx.stroke()
      }

      // 目标温度：红色虚线
      const targetY = toY(target)
      ctx.save()
      ctx.setLineDash([5, 4])
      ctx.strokeStyle = '#F87171'
      ctx.lineWidth = 1.2
      ctx.beginPath()
      ctx.moveTo(padding.left, targetY)
      ctx.lineTo(width - padding.right, targetY)
      ctx.stroke()
      ctx.restore()

      ctx.textAlign = 'right'
      ctx.fillStyle = '#F87171'
      ctx.fillText('目标 ' + target + '℃', width - padding.right, targetY - 7)
      ctx.textAlign = 'left'

      if (samples.length > 0) {
        // 曲线下方的渐变面积：上深下浅，像工业监控里的填充波形
        if (samples.length > 1) {
          const gradient = ctx.createLinearGradient(
            0,
            padding.top,
            0,
            padding.top + plotHeight
          )
          gradient.addColorStop(0, 'rgba(52, 211, 153, 0.30)')
          gradient.addColorStop(1, 'rgba(52, 211, 153, 0.02)')
          ctx.beginPath()
          ctx.moveTo(toX(0), toY(samples[0]))
          for (let i = 1; i < samples.length; i++) {
            ctx.lineTo(toX(i), toY(samples[i]))
          }
          ctx.lineTo(toX(samples.length - 1), padding.top + plotHeight)
          ctx.lineTo(toX(0), padding.top + plotHeight)
          ctx.closePath()
          ctx.fillStyle = gradient
          ctx.fill()
        }

        // 翡翠绿温度曲线
        ctx.beginPath()
        samples.forEach((temp, index) => {
          const x = toX(index)
          const y = toY(temp)
          if (index === 0) {
            ctx.moveTo(x, y)
          } else {
            ctx.lineTo(x, y)
          }
        })
        ctx.strokeStyle = '#34D399'
        ctx.lineWidth = 2
        ctx.lineJoin = 'round'
        ctx.lineCap = 'round'
        ctx.stroke()

        // 最新采样点：带光晕的小圆点
        const lastIndex = samples.length - 1
        const lastX = toX(lastIndex)
        const lastY = toY(samples[lastIndex])
        ctx.save()
        ctx.shadowColor = 'rgba(52, 211, 153, 0.9)'
        ctx.shadowBlur = 8
        ctx.fillStyle = '#A7F3D0'
        ctx.beginPath()
        ctx.arc(lastX, lastY, 3, 0, Math.PI * 2)
        ctx.fill()
        ctx.restore()
      }

      // x 轴两端的时间标签
      ctx.fillStyle = '#475569'
      ctx.fillText('0s', padding.left, height - 8)
      ctx.textAlign = 'right'
      ctx.fillText(span + 's', width - padding.right, height - 8)
      ctx.textAlign = 'left'
    },

    // 把菜谱步骤整理成时间轴数据结构
    buildTimeline(recipe: Recipe): TimelineStep[] {
      return recipe.steps.map((text, index): TimelineStep => {
        const param = recipe.stepParams[index]
        return {
          no: index + 1,
          text: text,
          meta: param
            ? `火力 ${param.power}W · 目标 ${param.temp}℃ · ${param.seconds}s`
            : '',
          status: index === 0 ? 'active' : 'pending',
        }
      })
    },

    // 点击菜谱卡片：选中并展开标准化参数，再次点击同一道菜则收起
    onRecipeTap(e: WechatMiniprogram.TouchEvent) {
      // 自检、炒制或连续排产过程中不允许换菜谱，先提示用户
      if (this.isDeviceBusy()) {
        wx.showToast({
          title: '设备运行中，请先停止或等待完成',
          icon: 'none',
        })
        return
      }

      const id = Number(e.currentTarget.dataset.id)

      // 再次点击已展开的菜谱：只收起参数，保留选中状态，方便直接启动
      if (this.data.expandedId === id) {
        this.setData({
          expandedId: 0,
          jsonOpen: false,
        })
        return
      }

      const recipe = this.data.recipes.find((item) => item.id === id)
      if (!recipe) {
        return
      }

      // 选中新菜谱时刷新遥测预览：锅体回到室温、曲线清空、时间轴等待重新生成
      const firstStep = recipe.stepParams[0]
      const previewTarget = firstStep ? firstStep.temp : recipe.targetTemp

      this.setData(
        {
          selectedId: id,
          selectedName: recipe.name,
          expandedId: id,
          jsonOpen: false,
          currentDishName: '',
          timelineSteps: [],
          selfCheckVisible: false,
          selfCheckPassed: false,
          selfCheckStep: 0,
          potTemp: 26,
          tempPercent: Math.round((26 / SAFETY_LIMIT_TEMP) * 100),
          targetTemp: previewTarget,
          tempDiff: Math.max(previewTarget - 26, 0),
          heatingPower: 0,
          stirRpm: 0,
          chartTargetTemp: recipe.targetTemp,
          chartSpanSeconds: Math.max(recipe.totalSeconds, 1),
          tempSamples: [26],
        },
        () => {
          this.drawTempChart()
        }
      )
    },

    // 展开 / 收起「标准 JSON 菜谱数据」预览
    toggleJson() {
      this.setData({
        jsonOpen: !this.data.jsonOpen,
      })
    },

    // 复制 AI 生成的标准 JSON 菜谱
    copyAiJson() {
      if (this.data.aiJsonText === '') {
        wx.showToast({
          title: '暂无可复制的 JSON',
          icon: 'none',
        })
        return
      }

      copyText(this.data.aiJsonText)
    },

    // 复制指定标准菜谱的 JSON 数据
    copyRecipeJson(e: WechatMiniprogram.TouchEvent) {
      const id = Number(e.currentTarget.dataset.id)
      const recipe = this.data.recipes.find((item) => item.id === id)
      if (!recipe) {
        return
      }

      copyText(recipe.jsonText)
    },

    // 点击「扫码切机」：扫描设备二维码/条码，确认后更新当前绑定的机台编号
    scanDevice() {
      // 自检、炒制或连续排产中换机会让操作对象变得不明确，先要求停机
      if (this.isDeviceBusy()) {
        wx.showToast({
          title: '设备运行中，请先停止再切机',
          icon: 'none',
        })
        return
      }

      if (typeof wx.scanCode !== 'function') {
        wx.showToast({
          title: '当前微信版本不支持扫码',
          icon: 'none',
        })
        return
      }

      wx.scanCode({
        // 二维码和条形码都支持，扫到什么就绑定什么
        scanType: ['qrCode', 'barCode'],
        success: (res) => {
          const deviceCode = (res.result || '').trim()
          if (deviceCode === '') {
            wx.showToast({
              title: '未读取到机台编号',
              icon: 'none',
            })
            return
          }

          // 换机属于设备关键操作，先让用户确认再更新绑定
          wx.showModal({
            title: '切换机台',
            content: '扫描到机台编号：' + deviceCode + '，确认切换绑定吗？',
            confirmText: '确认切换',
            confirmColor: '#07c160',
            success: (modalRes) => {
              if (!modalRes.confirm) {
                return
              }

              this.setData({ deviceCode: deviceCode })
              // 把机台编号写入缓存，下次打开小程序仍然保持绑定
              wx.setStorageSync(DEVICE_CODE_KEY, deviceCode)
              logInfo('ROBOT_SCAN_DEVICE', { deviceCode: deviceCode })
              wx.showToast({
                title: '已切换机台',
                icon: 'success',
              })
            },
          })
        },
        fail: (error) => {
          // 用户点左上角返回取消扫码属于正常操作，不弹错误提示
          const errMsg = error && error.errMsg ? error.errMsg : ''
          if (errMsg.indexOf('cancel') !== -1) {
            return
          }

          logWarn('ROBOT_SCAN_FAIL', { errMsg: errMsg })
          wx.showToast({
            title: '扫码失败，请重试',
            icon: 'none',
          })
        },
      })
    },

    // 点击「下发菜谱并启动单道炒制」：先确认安全条件，再执行机电自检
    startCooking() {
      if (this.isDeviceBusy()) {
        return
      }

      if (this.data.selectedId === 0) {
        wx.showToast({
          title: '请先选择一道标准菜谱',
          icon: 'none',
        })
        return
      }

      const recipe = this.data.recipes.find((item) => item.id === this.data.selectedId)
      if (!recipe) {
        return
      }

      // 设备控制属于关键操作，必须保留人工确认环节
      wx.showModal({
        title: '安全确认',
        content: `即将向机台 ${this.data.deviceCode} 下发「${recipe.name}」，请确认锅盖已关闭、料盒已就位。确认后先执行机电四项自检，再升温炒制。`,
        confirmText: '确认启动',
        confirmColor: '#07c160',
        success: (res) => {
          if (res.confirm) {
            // 单道炒制不消费排产队列，但要把上一轮的播报清掉
            this.setData({
              queueRunning: false,
              activeQueueKey: 0,
              queueBatchNames: [],
              queueAnnouncement: '',
            })
            this.scrollToTelemetry()
            this.runSelfCheck(() => this.beginCooking(recipe))
          }
        },
      })
    },

    // 炒前「机电四项自检」：1.5 秒内依次点亮四项状态，全绿后才允许升温
    runSelfCheck(onDone: () => void) {
      this.clearSelfCheckTimers()
      setKeepScreenOn(true)

      this.setData({
        selfChecking: true,
        selfCheckVisible: true,
        selfCheckStep: 0,
        selfCheckPassed: false,
        statusText: '联锁自检中',
        currentStep: '机电四项安全联锁自检中…',
        progress: 0,
        heatingPower: 0,
        stirRpm: 0,
      })

      // 四个检查项分别在 320 / 650 / 980 / 1320ms 点亮，最后再等 180ms
      // 总时长约 1.5 秒，既看得清流程，又不会让后厨等待太久
      const delays = [320, 650, 980, 1320]
      delays.forEach((delay, index) => {
        const timer = setTimeout(() => {
          this.setData({ selfCheckStep: index + 1 })

          if (index === delays.length - 1) {
            const finalTimer = setTimeout(() => {
              this.setData({
                selfChecking: false,
                selfCheckPassed: true,
              })
              logInfo('ROBOT_SELF_CHECK_PASS', {
                items: SELF_CHECK_ITEMS.length,
              })
              onDone()
            }, 180)
            selfCheckTimers.push(finalTimer)
          }
        }, delay)
        selfCheckTimers.push(timer)
      })
    },

    // ===== 多道菜连续排产队列 =====

    // 把菜谱加入待炒队列；同一道菜可以重复加入，方便连续炒两份
    addToQueue(e: WechatMiniprogram.TouchEvent) {
      if (this.isDeviceBusy()) {
        wx.showToast({
          title: '设备运行中，暂不能修改队列',
          icon: 'none',
        })
        return
      }

      const id = Number(e.currentTarget.dataset.id)
      const recipe = this.data.recipes.find((item) => item.id === id)
      if (!recipe) {
        return
      }

      const queueItem: QueueItem = {
        key: queueKeySeed,
        recipeId: recipe.id,
        name: recipe.name,
        emoji: recipe.emoji,
        status: 'waiting',
      }
      queueKeySeed += 1

      const queue = [...this.data.queue, queueItem]
      this.setData({
        queue,
        queueDoneCount: queue.filter((item) => item.status === 'done').length,
        queueAnnouncement: `已把「${recipe.name}」加入第 ${queue.length} 位`,
      })

      wx.showToast({
        title: '已加入排产队列',
        icon: 'none',
      })
    },

    // 从队列移除一道还没开始炒的菜
    removeQueueItem(e: WechatMiniprogram.TouchEvent) {
      if (this.data.cooking || this.data.selfChecking || this.data.queueRunning) {
        wx.showToast({
          title: '排产运行中，暂不能移除',
          icon: 'none',
        })
        return
      }

      const key = Number(e.currentTarget.dataset.key)
      const queue = this.data.queue.filter((item) => item.key !== key)

      this.setData({
        queue,
        queueDoneCount: queue.filter((item) => item.status === 'done').length,
        queueAnnouncement:
          queue.length === 0 ? '' : this.data.queueAnnouncement,
      })
    },

    // 清空排产队列：关键操作，先让用户确认
    clearQueue() {
      if (this.isDeviceBusy()) {
        wx.showToast({
          title: '设备运行中，暂不能清空队列',
          icon: 'none',
        })
        return
      }

      if (this.data.queue.length === 0) {
        return
      }

      wx.showModal({
        title: '清空排产队列',
        content: `确定移除队列里的 ${this.data.queue.length} 道菜吗？`,
        confirmText: '清空',
        confirmColor: '#fa5151',
        success: (res) => {
          if (!res.confirm) {
            return
          }

          this.setData({
            queue: [],
            queueDoneCount: 0,
            queueBatchNames: [],
            queueAnnouncement: '',
          })
          wx.showToast({
            title: '队列已清空',
            icon: 'success',
          })
        },
      })
    },

    // 一键连续自动执行：确认后先自检，再按顺序逐道炒制
    startQueue() {
      if (this.isDeviceBusy()) {
        return
      }

      const pending = this.data.queue.filter((item) => item.status !== 'done')
      if (pending.length === 0) {
        wx.showToast({
          title:
            this.data.queue.length === 0
              ? '请先把菜谱加入队列'
              : '队列已全部完成，请追加菜谱',
          icon: 'none',
        })
        return
      }

      const listText = pending
        .map((item, index) => `${index + 1}. ${item.name}`)
        .join('\n')

      wx.showModal({
        title: '连续排产确认',
        content: `即将按顺序连续炒制 ${pending.length} 道菜：\n${listText}\n\n请确认锅盖已关闭、料盒已就位。启动后先执行机电四项自检。`,
        confirmText: '确认启动',
        confirmColor: '#07c160',
        success: (res) => {
          if (!res.confirm) {
            return
          }

          logInfo('ROBOT_QUEUE_START', {
            pendingCount: pending.length,
            totalCount: this.data.queue.length,
          })

          // 上一轮被急停时留在“锅中”的节点恢复为待炒，已出锅的保持完成
          const queue: QueueItem[] = this.data.queue.map(
            (item): QueueItem => ({
              ...item,
              status: item.status === 'cooking' ? 'waiting' : item.status,
            })
          )

          this.setData({
            queue,
            queueDoneCount: queue.filter((item) => item.status === 'done').length,
            queueRunning: true,
            activeQueueKey: 0,
            queueBatchNames: [],
            queueAnnouncement: `连续排产已启动，共 ${pending.length} 道菜，正在执行机电联锁自检`,
            statusText: '联锁自检中',
          })

          this.scrollToTelemetry()
          this.runSelfCheck(() => this.startNextQueuedDish())
        },
      })
    },

    // 找出队列里下一道还没出锅的菜，交给 beginCooking
    startNextQueuedDish() {
      const queue: QueueItem[] = this.data.queue.map((item) => ({ ...item }))
      const nextIndex = queue.findIndex((item) => item.status !== 'done')

      if (nextIndex === -1) {
        this.finishQueue()
        return
      }

      const queueItem = queue[nextIndex]
      const recipe = this.data.recipes.find(
        (item) => item.id === queueItem.recipeId
      )

      // 菜谱被删除或缓存损坏时直接跳过，避免整条队列卡死
      if (!recipe) {
        queueItem.status = 'done'
        this.setData({
          queue,
          queueDoneCount: queue.filter((item) => item.status === 'done').length,
        })
        this.startNextQueuedDish()
        return
      }

      queueItem.status = 'cooking'
      const doneCount = queue.filter((item) => item.status === 'done').length
      const position = doneCount + 1

      this.setData(
        {
          queue,
          queueDoneCount: doneCount,
          activeQueueKey: queueItem.key,
          statusText: `连续炒制 ${position}/${queue.length}`,
          queueAnnouncement: `第 ${position}/${queue.length} 道「${recipe.name}」开始炒制`,
        },
        () => {
          this.beginCooking(recipe, queueItem.key)
        }
      )
    },

    // 真正开始模拟炒制：每秒推进一步，约 6 秒完成
    // queueKey > 0 表示这是连续排产队列中的一道菜
    beginCooking(recipe: Recipe, queueKey: number = 0) {
      // 启动炒制时让屏幕保持常亮，方便厨师随时查看锅温和进度
      setKeepScreenOn(true)

      // 先清掉可能残留的定时器，防止进度被重复推进
      this.clearCookTimer()

      const firstParam = recipe.stepParams[0]
      const firstTarget = firstParam ? firstParam.temp : recipe.targetTemp
      const initialPower = Math.round(firstParam ? firstParam.power : recipe.power)
      const initialRpm = Math.round(
        40 + (initialPower / SAFETY_LIMIT_POWER) * 25
      )
      const timelineSteps = this.buildTimeline(recipe)
      const statusText = queueKey > 0 ? this.data.statusText : '炒制中'

      this.setData(
        {
          cooking: true,
          statusText: statusText,
          currentDishName: recipe.name,
          potTemp: 26, // 模拟新一锅开始前锅体已经冷却
          tempPercent: Math.round((26 / SAFETY_LIMIT_TEMP) * 100),
          progress: 0,
          currentStep: `步骤 1/${recipe.steps.length}：${recipe.steps[0]}`,
          targetTemp: firstTarget,
          tempDiff: Math.max(firstTarget - 26, 0),
          heatingPower: initialPower,
          stirRpm: initialRpm,
          chartTargetTemp: recipe.targetTemp,
          chartSpanSeconds: Math.max(recipe.totalSeconds, 1),
          tempSamples: [26],
          timelineSteps: timelineSteps,
          activeQueueKey: queueKey,
        },
        () => {
          this.drawTempChart()
        }
      )

      // 已完成的秒数，每触发一次定时器就加 1
      let elapsedSeconds = 0

      cookTimer = setInterval(() => {
        elapsedSeconds += 1

        // 第 1 秒执行步骤 1，以此类推；最后一步之后保持不动
        const stepIndex = Math.min(elapsedSeconds - 1, recipe.steps.length - 1)
        const param = recipe.stepParams[stepIndex]
        const targetTemp = recipe.stepTemps[stepIndex]

        // 模拟锅温向该步骤的目标温度靠近，并加一点随机波动，让数字变化更真实
        const rawTemp =
          this.data.potTemp +
          (targetTemp - this.data.potTemp) * 0.7 +
          (Math.random() * 6 - 3)
        // 温度不能低于室温，也不能超过 240℃ 安全上限
        const potTemp = Math.min(
          Math.max(Math.round(rawTemp), 26),
          SAFETY_LIMIT_TEMP
        )

        const progress = Math.min(
          Math.round((elapsedSeconds / recipe.totalSeconds) * 100),
          100
        )
        const currentStep = `步骤 ${stepIndex + 1}/${recipe.steps.length}：${recipe.steps[stepIndex]}`
        const heatingPower = Math.round(param ? param.power : recipe.power)
        const stirRpm = Math.round(
          40 + (heatingPower / SAFETY_LIMIT_POWER) * 25
        )

        // 更新工艺时间轴：当前步骤绿色脉冲，之前打勾，之后灰色待命
        const timelineSteps: TimelineStep[] = this.data.timelineSteps.map(
          (step, index): TimelineStep => ({
            ...step,
            status:
              index < stepIndex
                ? 'done'
                : index === stepIndex
                ? 'active'
                : 'pending',
          })
        )

        // 每秒追加一个温度采样点，并限制数组长度，避免长时间运行时无限增长
        const span = Math.max(recipe.totalSeconds, 1)
        const maxPoints = Math.max(Math.min(span + 1, CHART_MAX_POINTS), 2)
        const tempSamples = [...this.data.tempSamples, potTemp].slice(
          -maxPoints
        )

        this.setData(
          {
            potTemp: potTemp,
            tempPercent: Math.round((potTemp / SAFETY_LIMIT_TEMP) * 100),
            progress: progress,
            currentStep: currentStep,
            targetTemp: targetTemp,
            tempDiff: targetTemp - potTemp,
            heatingPower: heatingPower,
            stirRpm: stirRpm,
            timelineSteps: timelineSteps,
            tempSamples: tempSamples,
          },
          () => {
            this.drawTempChart()
          }
        )

        // 到达总时长：结束本锅并提示出锅
        if (elapsedSeconds >= recipe.totalSeconds) {
          this.finishCooking(recipe)
        }
      }, 1000)
    },

    // 炒制完成：停止定时器、进度拉满、自动扣减食材，再按单道 / 队列分别处理
    finishCooking(recipe: Recipe) {
      this.clearCookTimer()
      // 出锅完成给一个轻震动确认
      vibrateShortMedium()

      // 先写一条出锅记录：无论单道还是连续排产，经营看板都能统计到
      const fromQueue = this.data.queueRunning && this.data.activeQueueKey > 0
      saveCookRecord(recipe.name, fromQueue ? 'queue' : 'single')

      const timelineSteps: TimelineStep[] = this.data.timelineSteps.map(
        (step): TimelineStep => ({ ...step, status: 'done' })
      )

      this.setData({
        cooking: false,
        progress: 100,
        currentStep: '本锅炒制完成，等待出锅',
        heatingPower: 0,
        stirRpm: 0,
        timelineSteps: timelineSteps,
        tempDiff: Math.max(this.data.targetTemp - this.data.potTemp, 0),
      })

      // 出锅后按菜谱的标准消耗清单自动扣减统一库存台账
      // 清单为空时 deductStock 内部会直接跳过，不会出错
      deductStock(recipe.consumptions)
      const inventoryItems = this.refreshInventory()
      const lowNames = inventoryItems
        .filter((item) => item.low)
        .map((item) => item.name)

      // 连续排产模式：标记本道已出锅，播报进度后自动切下一道
      if (fromQueue) {
        const queue: QueueItem[] = this.data.queue.map(
          (item): QueueItem => ({
            ...item,
            status:
              item.key === this.data.activeQueueKey ? 'done' : item.status,
          })
        )
        const doneCount = queue.filter((item) => item.status === 'done').length
        const queueBatchNames = [...this.data.queueBatchNames, recipe.name]
        const lowTip =
          lowNames.length > 0 ? `；${lowNames.join('、')}库存告急` : ''

        logInfo('ROBOT_QUEUE_DISH_DONE', {
          dishName: recipe.name,
          doneCount: doneCount,
          totalCount: queue.length,
        })

        this.setData({
          queue,
          queueDoneCount: doneCount,
          queueBatchNames,
          activeQueueKey: 0,
          statusText: '换锅待命',
          currentStep: `第 ${doneCount}/${queue.length} 道「${recipe.name}」已出锅，正在切换下一道…`,
          queueAnnouncement: `第 ${doneCount}/${queue.length} 道「${recipe.name}」出锅，库存已扣减${lowTip}`,
        })

        wx.showToast({
          title: `${doneCount}/${queue.length} 出锅 · ${recipe.name}`,
          icon: 'none',
        })

        // 留 1.2 秒让厨师看到出锅播报，再自动开始下一道
        queueNextTimer = setTimeout(() => {
          queueNextTimer = null
          this.startNextQueuedDish()
        }, 1200)
        return
      }

      // 单道菜模式：恢复正常息屏，保留原来的出锅明细弹窗
      setKeepScreenOn(false)
      this.setData({
        statusText: '待机中',
      })

      let message = `「${recipe.name}」已按标准菜谱完成炒制，请及时取餐。`

      if (recipe.consumptions.length > 0) {
        // 把本次扣减的食材整理成明细，放进出锅弹窗里方便厨师核对
        const detailLines = recipe.consumptions.map(
          (item) => `${item.name} -${item.amount}${item.unit}`
        )
        message += '\n\n本次扣料明细：\n' + detailLines.join('\n')

        // 跌破安全线时，在同一个弹窗里直接提醒厨师采购
        if (lowNames.length > 0) {
          message += `\n⚠ ${lowNames.join('、')}库存告急，请及时采购。`
        }
      } else {
        message += '\n\n本菜谱没有登记标准食材消耗，本次未扣减库存。'
      }

      wx.showModal({
        title: '出锅完成',
        content: message,
        showCancel: false,
        confirmText: '好的',
        confirmColor: '#07c160',
      })
    },

    // 整条排产队列全部出锅：恢复息屏并给出本批次总结
    finishQueue() {
      this.clearCookTimer()
      this.clearQueueNextTimer()
      setKeepScreenOn(false)

      const names = this.data.queueBatchNames
      const lowNames = this.data.inventoryItems
        .filter((item) => item.low)
        .map((item) => item.name)

      logInfo('ROBOT_QUEUE_FINISH', {
        count: names.length,
      })

      this.setData({
        queueRunning: false,
        cooking: false,
        statusText: '待机中',
        progress: 100,
        currentStep: '连续排产完成，等待取餐',
        heatingPower: 0,
        stirRpm: 0,
        activeQueueKey: 0,
        queueAnnouncement: `本批次连续排产完成，共出锅 ${names.length} 道菜`,
      })

      let message =
        `本批次连续排产完成，共出锅 ${names.length} 道菜：\n` +
        names.map((name, index) => `${index + 1}. ${name}`).join('\n')
      message += '\n\n每道菜都已按标准食材清单自动扣减库存。'
      if (lowNames.length > 0) {
        message += `\n⚠ ${lowNames.join('、')}库存告急，请及时采购。`
      }

      wx.showModal({
        title: '连续排产完成',
        content: message,
        showCancel: false,
        confirmText: '好的',
        confirmColor: '#07c160',
      })
    },

    // 点击「紧急停止」：安全动作要求立刻生效，不再二次确认，直接停机并复位
    emergencyStop() {
      if (!this.data.cooking && !this.data.selfChecking && !this.data.queueRunning) {
        return
      }

      // 紧急停止是安全动作：强震动提醒周围人员注意
      logWarn('ROBOT_EMERGENCY_STOP', {
        cooking: this.data.cooking,
        selfChecking: this.data.selfChecking,
        queueRunning: this.data.queueRunning,
      })
      vibrateLong()
      this.stopCooking('已急停', '已紧急停止，设备已复位待机')

      // 锅温、曲线、自检和时间轴一并复位，下一次启动从 26℃ 重新开始
      this.setData({
        potTemp: 26,
        tempPercent: Math.round((26 / SAFETY_LIMIT_TEMP) * 100),
        currentDishName: '',
        targetTemp: 26,
        tempDiff: 0,
        chartTargetTemp: 180,
        chartSpanSeconds: 10,
        tempSamples: [26],
        selfCheckVisible: false,
        selfCheckPassed: false,
        selfCheckStep: 0,
        timelineSteps: [],
        queueBatchNames: [],
        queueAnnouncement: '已紧急停止，排产任务已暂停，可重新启动',
      })
      this.drawTempChart()

      wx.showToast({
        title: '已停止并复位',
        icon: 'success',
      })
    },

    // 停止炒制并更新状态文案，供紧急停止、切页和异常兜底复用
    stopCooking(statusText: string, currentStep: string) {
      this.clearCookTimer()
      this.clearSelfCheckTimers()
      this.clearQueueNextTimer()
      // 无论哪种原因停止，都恢复屏幕常亮设置
      setKeepScreenOn(false)

      // 正在锅中的队列节点退回“待炒”，下次一键执行时会重新炒这一道
      const queue: QueueItem[] = this.data.queue.map(
        (item): QueueItem => ({
          ...item,
          status: item.status === 'cooking' ? 'waiting' : item.status,
        })
      )
      // 进行到一半的步骤取消绿色脉冲，时间轴显示为“已暂停”
      const timelineSteps: TimelineStep[] = this.data.timelineSteps.map(
        (step): TimelineStep => ({
          ...step,
          status: step.status === 'active' ? 'pending' : step.status,
        })
      )

      this.setData({
        cooking: false,
        selfChecking: false,
        queueRunning: false,
        activeQueueKey: 0,
        statusText: statusText,
        progress: 0,
        currentStep: currentStep,
        heatingPower: 0,
        stirRpm: 0,
        selfCheckVisible: false,
        selfCheckPassed: false,
        selfCheckStep: 0,
        queue: queue,
        queueDoneCount: queue.filter((item) => item.status === 'done').length,
        timelineSteps: timelineSteps,
      })
    },

    // 清理炒制定时器；定时器编号为 null 时说明当前没有任务
    clearCookTimer() {
      if (cookTimer !== null) {
        clearInterval(cookTimer)
        cookTimer = null
      }
    },

    // 清理机电自检的所有延时任务
    clearSelfCheckTimers() {
      selfCheckTimers.forEach((id) => clearTimeout(id))
      selfCheckTimers = []
    },

    // 清理两道菜之间的换锅延时
    clearQueueNextTimer() {
      if (queueNextTimer !== null) {
        clearTimeout(queueNextTimer)
        queueNextTimer = null
      }
    },

    // ===== 实时库存与缺货预警 =====

    // 从本地缓存重新读取库存；返回最新列表，供出锅弹窗提示使用
    refreshInventory(): InventoryStatusItem[] {
      const inventoryItems = getInventoryStatus()
      const lowCount = inventoryItems.filter((item) => item.low).length

      this.setData({
        inventoryItems,
        lowCount,
      })
      return inventoryItems
    },

    // 展开 / 收起库存预警栏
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

    // ===== AI 菜谱数字化翻译官 =====

    // 展开 / 收起 AI 生成面板
    toggleAiPanel() {
      this.setData({
        aiPanelOpen: !this.data.aiPanelOpen,
      })
    },

    // 一键填入示例口语，方便现场演示
    fillAiExample() {
      this.setData({
        aiText: AI_EXAMPLE_TEXT,
      })
    },

    // 记录大厨输入的口语描述
    onAiTextInput(e: WechatMiniprogram.Input) {
      this.setData({
        aiText: e.detail.value,
      })
    },

    // 拍照 / 从相册选择手写菜谱
    chooseAiImage() {
      if (this.data.aiLoading) {
        wx.showToast({
          title: 'AI 正在翻译中，请稍候',
          icon: 'none',
        })
        return
      }

      wx.chooseMedia({
        count: 1, // 只选 1 张手写菜谱
        mediaType: ['image'],
        sourceType: ['album', 'camera'],
        success: (res) => {
          // 换了新图片后清空旧结果，避免保存到和图片不对应的菜谱
          this.setData({
            aiImagePath: res.tempFiles[0].tempFilePath,
            aiResult: null,
            aiJsonText: '',
            aiSafetyIssues: [],
            aiSafe: false,
          })
        },
      })
    },

    // 移除已选择的手写菜谱图片
    clearAiImage() {
      this.setData({
        aiImagePath: '',
      })
    },

    // 点击「AI 翻译成标准菜谱」
    generateAiRecipe() {
      if (this.data.aiLoading) {
        return
      }

      const userText = this.data.aiText.trim()
      if (userText === '' && this.data.aiImagePath === '') {
        wx.showToast({
          title: '请先输入口语菜谱或上传手写菜谱照片',
          icon: 'none',
        })
        return
      }

      // 没有配置真实 API Key：弹窗提示后走内置模拟转换，保证演示不中断
      if (!isApiKeyConfigured()) {
        wx.showModal({
          title: '演示模式',
          content: '未配置真实 API Key，将使用内置模拟转换结果，确保演示不中断。',
          showCancel: false,
          confirmText: '继续演示',
          success: () => {
            this.runMockAiConvert()
          },
        })
        return
      }

      this.convertWithApi()
    },

    // 真实转换流程：压缩图片 -> 转 Base64 -> 请求 DeepSeek 大模型 -> 本地安全校验
    async convertWithApi() {
      this.setData({
        aiLoading: true,
        aiSafe: false,
      })

      try {
        // 断网前置检测：没有网络时立刻弹窗提示，连图片压缩都不做
        const networkReady = await ensureNetworkAvailable()
        if (!networkReady) {
          this.setData({ aiLoading: false })
          return
        }

        let base64Image = ''
        if (this.data.aiImagePath !== '') {
          // 先压缩再读取，尽量避免原图过大导致请求超时
          const compressedPath = await compressImage(this.data.aiImagePath)
          base64Image = await readImageAsBase64(compressedPath)
        }

        const recipe = await requestAiRecipe(this.data.aiText.trim(), base64Image)
        this.applyAiResult(recipe, false)
      } catch (error) {
        // 控制台保留完整错误信息，页面用中文弹窗告诉用户发生了什么
        console.error('AI 菜谱翻译失败：', error)
        this.setData({ aiLoading: false })

        const message = error instanceof Error ? error.message : 'AI 翻译失败，请稍后重试'

        // 把真实错误写入微信实时日志：后台可按 AI_RECIPE_FAIL 搜索
        logError('AI_RECIPE_FAIL', { errMsg: message })

        wx.showModal({
          title: 'AI 翻译失败',
          content: message + '\n\n可以使用内置模拟菜谱继续演示。',
          cancelText: '取消',
          confirmText: '使用模拟结果',
          confirmColor: '#07c160',
          success: (res) => {
            if (res.confirm) {
              this.runMockAiConvert()
            }
          },
        })
      }
    },

    // 内置模拟转换：故意从大厨口语里识别功率、温度、盐量，
    // 输入“5000W、300度、50克盐”时会得到超标菜谱，方便演示红线拦截
    runMockAiConvert() {
      this.setData({
        aiLoading: true,
        aiSafe: false,
      })

      // 模拟 AI 翻译耗时 0.8 秒，让加载状态能被看到
      setTimeout(() => {
        const mockRecipe = buildMockAiRecipe(this.data.aiText.trim())
        this.applyAiResult(mockRecipe, true)
      }, 800)
    },

    // 统一处理生成结果：更新 JSON、自动做安全红线校验、控制保存按钮
    applyAiResult(recipe: AiRecipe, usingMock: boolean) {
      const issues = collectSafetyIssues(recipe)

      // 触发安全红线拦截时用强震动提醒，避免厨师忽略红色警告
      if (issues.length > 0) {
        vibrateLong()
        logWarn('AI_RECIPE_SAFETY_BLOCK', {
          dishName: recipe.dish_name,
          issues: issues,
        })
      }

      this.setData({
        aiLoading: false,
        aiResult: recipe,
        aiJsonText: JSON.stringify(recipe, null, 2),
        aiSafetyIssues: issues,
        aiSafe: issues.length === 0,
        aiUsingMock: usingMock,
      })
    },

    // 手动修改某一步的安全参数：改完立刻重新校验
    onAiStepInput(e: WechatMiniprogram.Input) {
      const aiResult = this.data.aiResult
      if (!aiResult) {
        return
      }

      const index = Number(e.currentTarget.dataset.index)
      const field = String(e.currentTarget.dataset.field)
      const inputText = e.detail.value

      // 输入框清空或输入了非数字时，先按 0 处理；负数也统一改成 0
      const numberValue = inputText === '' ? 0 : Number(inputText)
      const safeValue = isNaN(numberValue) ? 0 : Math.max(numberValue, 0)

      // 先拷贝一份步骤再修改，避免直接改动 data 里的原对象
      const steps = aiResult.steps.map((step) => ({ ...step }))
      const targetStep = steps[index]
      if (!targetStep) {
        return
      }

      if (field === 'power_w') {
        targetStep.power_w = safeValue
      } else if (field === 'target_temp_c') {
        targetStep.target_temp_c = safeValue
      } else if (field === 'salt_g') {
        targetStep.salt_g = safeValue
      } else {
        return
      }

      const newRecipe: AiRecipe = {
        ...aiResult,
        steps: steps,
      }
      const issues = collectSafetyIssues(newRecipe)

      this.setData({
        aiResult: newRecipe,
        aiJsonText: JSON.stringify(newRecipe, null, 2),
        aiSafetyIssues: issues,
        aiSafe: issues.length === 0,
      })
    },

    // 保存到本地菜谱库：关键操作先弹窗确认
    saveAiRecipe() {
      const aiResult = this.data.aiResult
      if (!aiResult) {
        return
      }

      // 安全红线不通过时绝对不允许保存
      if (!this.data.aiSafe) {
        wx.showToast({
          title: '存在安全红线超限，禁止保存',
          icon: 'none',
        })
        return
      }

      // 自检、炒制或连续排产过程中不允许换菜谱，等完成或急停后再保存
      if (this.isDeviceBusy()) {
        wx.showToast({
          title: '设备运行中，请先停止或等待完成',
          icon: 'none',
        })
        return
      }

      wx.showModal({
        title: '保存到菜谱库',
        content: `确认把「${aiResult.dish_name}」保存到本地菜谱库吗？共 ${aiResult.steps.length} 步，已通过安全红线校验。`,
        confirmText: '确认保存',
        confirmColor: '#07c160',
        success: (res) => {
          if (!res.confirm) {
            return
          }

          const newSaved: SavedAiRecipe = {
            id: Date.now(),
            emoji: '🤖',
            desc: `AI 数字化菜谱 · ${aiResult.steps.length} 步 · 安全校验通过`,
            recipe: aiResult,
          }

          // 最新的 AI 菜谱放最前面，并写入本地缓存
          const savedList = [newSaved, ...loadSavedAiRecipes()]
          wx.setStorageSync(CUSTOM_RECIPE_KEY, savedList)

          // 立刻刷新页面列表，并选中刚保存的菜谱，方便直接下发炒制
          const newRecipe = buildAiRecipeFromSaved(newSaved)
          this.setData({
            recipes: [newRecipe, ...this.data.recipes],
            selectedId: newRecipe.id,
            selectedName: newRecipe.name,
            expandedId: newRecipe.id,
            jsonOpen: false,
            aiPanelOpen: false,
            aiResult: null,
            aiJsonText: '',
            aiSafetyIssues: [],
            aiSafe: false,
            aiText: '',
            aiImagePath: '',
            aiUsingMock: false,
          })

          wx.showToast({
            title: '已保存到菜谱库',
            icon: 'success',
          })
        },
      })
    },
  },
})
