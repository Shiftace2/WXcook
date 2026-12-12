// logger.ts
// 统一日志工具：微信实时日志 + 设备环境 + 网络状态
// 为什么需要它：用户在其他手机上出错时，我们看不到对方手机的控制台，
// 只能靠微信公众平台后台（开发管理 -> 运维中心 -> 实时日志）排查。
// 每次上报 error 时会自动带上机型、系统、微信版本和网络状态，方便定位问题。

// 实时日志单次上报有 5KB 大小限制，这里把长文本截断，避免整条日志被丢弃
const MAX_LOG_TEXT_LENGTH = 1000

// wx.getDeviceInfo() 的返回值：只声明我们会用到的字段
interface DeviceInfoLike {
  brand?: string
  model?: string
  system?: string
  platform?: string
}

// wx.getAppBaseInfo() 的返回值：只声明我们会用到的字段
interface AppBaseInfoLike {
  version?: string    // 微信客户端版本
  SDKVersion?: string // 小程序基础库版本
  host?: { version?: string } // 个别版本把宿主版本放在 host 里
}

interface NetworkTypeResult {
  networkType: string
}

// 这些接口在旧版基础库或旧版 TypeScript 类型声明里可能不存在，
// 所以单独声明一份「可能没有」的安全类型，调用前再逐个判断
interface LoggerWxApi {
  getRealtimeLogManager?: () => WechatMiniprogram.RealtimeLogManager
  getDeviceInfo?: () => DeviceInfoLike
  getAppBaseInfo?: () => AppBaseInfoLike
  getNetworkType?: (options: {
    success?: (res: NetworkTypeResult) => void
    fail?: (error: unknown) => void
  }) => void
}

// 通过 unknown 中转后再断言，避免和旧版类型声明冲突
const loggerWx = wx as unknown as LoggerWxApi

// 日志管理器只获取一次；旧版基础库没有这个能力时保持 null
let logManager: WechatMiniprogram.RealtimeLogManager | null = null
let logManagerReady = false

// 设备环境在运行期间不会变化，读取一次后缓存起来
let deviceEnvironment: Record<string, unknown> | null = null

// 获取实时日志管理器；旧版基础库没有这个能力时返回 null
function getLogManager(): WechatMiniprogram.RealtimeLogManager | null {
  if (logManagerReady) {
    return logManager
  }

  logManagerReady = true
  try {
    if (typeof loggerWx.getRealtimeLogManager === 'function') {
      logManager = loggerWx.getRealtimeLogManager()
    }
  } catch (error) {
    // 日志能力不可用时不能影响业务，只在控制台提示
    console.warn('获取实时日志管理器失败：', error)
    logManager = null
  }

  return logManager
}

// 读取设备环境和微信版本；接口不存在或调用失败时统一返回「未知」
function readDeviceEnvironment(): Record<string, unknown> {
  const environment: Record<string, unknown> = {
    deviceBrand: '未知',
    deviceModel: '未知',
    deviceSystem: '未知',
    devicePlatform: '未知',
    wechatVersion: '未知',
    sdkVersion: '未知',
  }

  try {
    if (typeof loggerWx.getDeviceInfo === 'function') {
      const device = loggerWx.getDeviceInfo()
      environment.deviceBrand = device.brand || '未知'
      environment.deviceModel = device.model || '未知'
      environment.deviceSystem = device.system || '未知'
      environment.devicePlatform = device.platform || '未知'
    }
  } catch (error) {
    console.warn('读取设备信息失败：', error)
  }

  try {
    if (typeof loggerWx.getAppBaseInfo === 'function') {
      const appBase = loggerWx.getAppBaseInfo()
      environment.wechatVersion =
        appBase.version || (appBase.host && appBase.host.version) || '未知'
      environment.sdkVersion = appBase.SDKVersion || '未知'
    }
  } catch (error) {
    console.warn('读取微信版本信息失败：', error)
  }

  return environment
}

function getDeviceEnvironment(): Record<string, unknown> {
  if (!deviceEnvironment) {
    deviceEnvironment = readDeviceEnvironment()
  }
  return deviceEnvironment
}

// 异步查询当前网络类型；查询失败时返回 unknown，绝不阻塞日志上报
function getNetworkType(callback: (networkType: string) => void): void {
  if (typeof loggerWx.getNetworkType !== 'function') {
    callback('unknown')
    return
  }

  // 防止 success 和 fail 都被触发时重复上报
  let finished = false
  const finish = (networkType: string): void => {
    if (finished) {
      return
    }
    finished = true
    callback(networkType)
  }

  try {
    loggerWx.getNetworkType({
      success: (res) => {
        finish(res.networkType || 'unknown')
      },
      fail: () => {
        finish('unknown')
      },
    })
  } catch (error) {
    console.warn('读取网络状态失败：', error)
    finish('unknown')
  }
}

// 把任意值转成适合上报的短文本，防止单个字段把整条日志撑爆
function toLogValue(value: unknown): unknown {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value
  }

  let text = ''
  if (typeof value === 'string') {
    text = value
  } else {
    try {
      const json = JSON.stringify(value)
      text = json === undefined ? String(value) : json
    } catch {
      // 对象里可能有循环引用，JSON.stringify 会报错，退化成普通字符串
      text = String(value)
    }
  }

  return text.length > MAX_LOG_TEXT_LENGTH
    ? text.slice(0, MAX_LOG_TEXT_LENGTH) + '...(已截断)'
    : text
}

// 统一写入实时日志；日志本身失败也绝不打断业务流程
function writeLog(
  level: 'info' | 'warn' | 'error',
  tag: string,
  data?: Record<string, unknown>
): void {
  const manager = getLogManager()
  if (!manager) {
    return
  }

  try {
    if (!data) {
      if (level === 'info') {
        manager.info(tag)
      } else if (level === 'warn') {
        manager.warn(tag)
      } else {
        manager.error(tag)
      }
      return
    }

    // 逐个字段截断，避免某个超长字段（例如接口返回内容）超过 5KB
    const safeData: Record<string, unknown> = {}
    Object.keys(data).forEach((key) => {
      safeData[key] = toLogValue(data[key])
    })

    if (level === 'info') {
      manager.info(tag, safeData)
    } else if (level === 'warn') {
      manager.warn(tag, safeData)
    } else {
      manager.error(tag, safeData)
    }
  } catch (error) {
    console.warn('实时日志上报失败：', error)
  }
}

// 正常流程节点：选图、压缩、发起请求、返回状态码等
export function logInfo(tag: string, data?: Record<string, unknown>): void {
  writeLog('info', tag, data)
}

// 不中断流程的异常：例如图片压缩失败后改用原图
export function logWarn(tag: string, data?: Record<string, unknown>): void {
  writeLog('warn', tag, data)
}

// 导致流程失败的真实错误：自动附带设备环境和网络状态
export function logError(tag: string, data: Record<string, unknown>): void {
  // 先合并设备环境，再合并调用方传入的业务字段（业务字段可以覆盖同名项）
  const errorData: Record<string, unknown> = {
    ...getDeviceEnvironment(),
    ...data,
    reportTime: new Date().toISOString(),
  }

  // getNetworkType 是异步接口，等查到网络类型后再写入，保证每条 error 都带网络状态
  getNetworkType((networkType) => {
    errorData.networkType = networkType
    writeLog('error', tag, errorData)
  })
}
