// native.ts
// 微信原生交互小工具：震动反馈、剪贴板、防息屏
// 统一做存在性判断和 try-catch，旧版本微信缺少接口时不会闪退

// 强震动：紧急停止、安全红线拦截等需要立刻提醒用户的场景
export function vibrateLong(): void {
  try {
    if (typeof wx.vibrateLong === 'function') {
      wx.vibrateLong({})
    }
  } catch (error) {
    console.warn('强震动反馈失败：', error)
  }
}

// 轻震动：出锅完成、入库成功等正常流程的确认反馈
export function vibrateShortMedium(): void {
  try {
    if (typeof wx.vibrateShort === 'function') {
      wx.vibrateShort({ type: 'medium' })
    }
  } catch (error) {
    console.warn('轻震动反馈失败：', error)
  }
}

// 复制文本到剪贴板，成功后轻提示「已复制」
export function copyText(text: string): void {
  if (typeof wx.setClipboardData !== 'function') {
    wx.showToast({
      title: '当前微信版本不支持复制',
      icon: 'none',
    })
    return
  }

  try {
    wx.setClipboardData({
      data: text,
      success: () => {
        wx.showToast({
          title: '已复制',
          icon: 'success',
        })
      },
      fail: () => {
        wx.showToast({
          title: '复制失败，请重试',
          icon: 'none',
        })
      },
    })
  } catch (error) {
    console.warn('复制到剪贴板失败：', error)
    wx.showToast({
      title: '复制失败，请重试',
      icon: 'none',
    })
  }
}

// 设置是否保持屏幕常亮；旧版本不支持时静默跳过
export function setKeepScreenOn(keepScreenOn: boolean): void {
  try {
    if (typeof wx.setKeepScreenOn === 'function') {
      wx.setKeepScreenOn({
        keepScreenOn: keepScreenOn,
        fail: () => {
          // 常亮设置失败不影响炒制流程，只打印日志方便排查
          console.warn('设置屏幕常亮失败：', keepScreenOn)
        },
      })
    }
  } catch (error) {
    console.warn('设置屏幕常亮失败：', error)
  }
}
