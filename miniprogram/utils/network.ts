// network.ts
// 网络前置检查：调用大模型接口前，先确认手机当前能上网

import { logWarn } from './logger'

export interface NetworkCheckResult {
  available: boolean  // 是否可以发起网络请求
  networkType: string // 微信返回的网络类型
}

// 查询网络状态；查询接口不存在或调用失败时不拦截请求，
// 避免旧机型因为读不到网络状态而永远用不了 AI 功能
export function checkNetworkAvailable(): Promise<NetworkCheckResult> {
  return new Promise((resolve) => {
    if (typeof wx.getNetworkType !== 'function') {
      resolve({ available: true, networkType: 'unknown' })
      return
    }

    // 防止 success 和 fail 都被触发时重复返回
    let finished = false
    const finish = (result: NetworkCheckResult): void => {
      if (finished) {
        return
      }
      finished = true
      resolve(result)
    }

    try {
      wx.getNetworkType({
        success: (res) => {
          finish({
            available: res.networkType !== 'none',
            networkType: res.networkType,
          })
        },
        fail: () => {
          finish({ available: true, networkType: 'unknown' })
        },
      })
    } catch (error) {
      console.warn('查询网络状态失败：', error)
      finish({ available: true, networkType: 'unknown' })
    }
  })
}

// 检查网络：无网络时弹窗提示并记录日志，返回 false 表示调用方应终止请求
export async function ensureNetworkAvailable(): Promise<boolean> {
  const result = await checkNetworkAvailable()
  if (result.available) {
    return true
  }

  // 断网属于用户环境问题，用 warn 记录，避免刷屏占用 error 日志
  logWarn('NETWORK_OFFLINE', { networkType: result.networkType })

  wx.showModal({
    title: '网络不可用',
    content: '当前无网络连接，请检查 Wi-Fi 或移动数据',
    showCancel: false,
    confirmText: '知道了',
  })
  return false
}
