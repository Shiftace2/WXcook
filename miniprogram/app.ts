// app.ts
import { logError, logInfo, logWarn } from './utils/logger'

// 检查小程序版本更新：新版本下载完成后提示用户重启
function setupUpdateManager(): void {
  // 旧版基础库没有这个接口时直接跳过，避免启动时报错
  if (typeof wx.getUpdateManager !== 'function') {
    return
  }

  try {
    const updateManager = wx.getUpdateManager()

    // 微信冷启动时会自动检查更新，这里只记录检查结果，方便后台排查
    updateManager.onCheckForUpdate((res) => {
      logInfo('APP_UPDATE_CHECK', { hasUpdate: res.hasUpdate })
    })

    // 新版本已经下载完成：弹窗询问用户是否立即重启
    updateManager.onUpdateReady(() => {
      logInfo('APP_UPDATE_READY')
      wx.showModal({
        title: '版本更新',
        content: '新版本已就绪，是否立即重启更新？',
        confirmText: '立即重启',
        cancelText: '稍后再说',
        success: (res) => {
          if (res.confirm) {
            try {
              updateManager.applyUpdate()
            } catch (error) {
              console.warn('应用新版本失败：', error)
            }
          }
        },
      })
    })

    // 下载失败时给一个轻提示，当前版本仍然可以继续使用
    updateManager.onUpdateFailed(() => {
      logWarn('APP_UPDATE_FAILED')
      wx.showToast({
        title: '新版本下载失败，请稍后重试',
        icon: 'none',
      })
    })
  } catch (error) {
    console.warn('初始化版本更新检查失败：', error)
    logError('APP_UPDATE_MANAGER_FAIL', {
      errMsg: error instanceof Error ? error.message : String(error),
    })
  }
}

App<IAppOption>({
  globalData: {},
  onLaunch() {
    // 展示本地存储能力
    const logs = wx.getStorageSync('logs') || []
    logs.unshift(Date.now())
    wx.setStorageSync('logs', logs)

    // 登录
    wx.login({
      success: res => {
        console.log(res.code)
        // 发送 res.code 到后台换取 openId, sessionKey, unionId
      },
    })

    // 检查小程序是否有新版本
    setupUpdateManager()
  },

  // 全局脚本错误：自动写入实时日志，后台可按 APP_ON_ERROR 搜索
  onError(error: string) {
    console.error('小程序发生未捕获错误：', error)
    logError('APP_ON_ERROR', { errMsg: error })
  },

  // 未处理的 Promise 异常：同样写入实时日志
  onUnhandledRejection(res) {
    const reason: unknown = res.reason
    const errMsg = reason instanceof Error ? reason.message : String(reason)
    const stack = reason instanceof Error && reason.stack ? reason.stack : ''

    console.error('小程序发生未处理的 Promise 异常：', reason)
    logError('APP_UNHANDLED_REJECTION', {
      errMsg: errMsg,
      stack: stack,
      reason: reason,
    })
  },
})
