// inventory.ts
// 后厨食材库存台账：统一读写本地缓存，供「智能入库」和「炒菜机台」两个页面共用
// 设计思路：所有库存都换算成克（g）或毫升（ml）保存，页面只负责展示，
// 这样入库累加和炒菜扣减都只需要做简单的加减法

// 本地缓存中保存库存台账用的键名
const STORAGE_KEY = 'kitchen_inventory'

// 库存单位：克或毫升
export type InventoryUnit = 'g' | 'ml'

// 一条库存记录
export interface InventoryItem {
  name: string        // 食材名称
  amount: number      // 当前库存数量（g 或 ml）
  unit: InventoryUnit // 计量单位
  safeStock: number   // 安全预警阈值：低于这个数量就要标红提醒采购
}

// 带预警状态的库存记录（页面展示用）
export interface InventoryStatusItem extends InventoryItem {
  low: boolean // 是否低于安全线（true 时页面标红并置顶）
}

// 菜谱消耗清单里的一项食材
export interface IngredientConsumption {
  name: string
  amount: number
  unit: InventoryUnit
}

// 默认演示库存：首次进入小程序时写入本地缓存
// 除了题目要求的 6 种常用食材，还补充了 3 道内置菜谱需要的主料和配料，
// 保证「出锅自动扣减」在演示时每一道菜都能扣到对应的食材
const DEFAULT_INVENTORY: InventoryItem[] = [
  { name: '土豆', amount: 5000, unit: 'g', safeStock: 600 },
  { name: '番茄', amount: 1200, unit: 'g', safeStock: 600 },
  { name: '鸡蛋', amount: 1000, unit: 'g', safeStock: 600 },
  { name: '鸡肉', amount: 1500, unit: 'g', safeStock: 600 },
  { name: '食用油', amount: 2000, unit: 'ml', safeStock: 600 },
  // 盐每次用量很小，如果也按 600 作为安全线，刚初始化就会误报，所以单独设置
  { name: '食用盐', amount: 500, unit: 'g', safeStock: 200 },
  { name: '青椒', amount: 1200, unit: 'g', safeStock: 400 },
  { name: '五花肉', amount: 1500, unit: 'g', safeStock: 500 },
  { name: '花生', amount: 800, unit: 'g', safeStock: 300 },
  { name: '干辣椒', amount: 300, unit: 'g', safeStock: 100 },
]

// 保留一位小数，避免 2000 - 25.5 这类运算出现很长的浮点尾巴
function roundTo1(value: number): number {
  return Math.round(value * 10) / 10
}

// 复制一份默认库存，避免页面直接改到模块里的常量对象
function createDefaultInventory(): InventoryItem[] {
  return DEFAULT_INVENTORY.map((item) => ({ ...item }))
}

// 把库存数组写入本地缓存
function saveInventory(inventory: InventoryItem[]): void {
  wx.setStorageSync(STORAGE_KEY, inventory)
}

// 检查缓存里的一条数据是不是合法的库存记录
// 本地缓存可能被手动改坏，读取时先过滤一遍，避免页面因为脏数据崩溃
function isInventoryItem(value: unknown): value is InventoryItem {
  if (!value || typeof value !== 'object') {
    return false
  }

  const item = value as Record<string, unknown>
  return (
    typeof item.name === 'string' &&
    typeof item.amount === 'number' &&
    !isNaN(item.amount) &&
    (item.unit === 'g' || item.unit === 'ml') &&
    typeof item.safeStock === 'number' &&
    !isNaN(item.safeStock)
  )
}

// 读取库存台账
// 缓存为空或数据损坏时，自动写入默认演示库存并返回
export function getInventory(): InventoryItem[] {
  const saved = wx.getStorageSync(STORAGE_KEY)

  if (!Array.isArray(saved)) {
    const defaults = createDefaultInventory()
    saveInventory(defaults)
    return defaults
  }

  // 以默认库存为底稿，再用缓存里的数量覆盖，这样以后新增默认食材也能自动补上
  const inventory = createDefaultInventory()
  let hasValidItem = false

  saved.forEach((value: unknown) => {
    if (!isInventoryItem(value)) {
      return
    }

    hasValidItem = true
    const savedItem: InventoryItem = {
      name: value.name,
      amount: Math.max(0, roundTo1(value.amount)),
      unit: value.unit,
      safeStock: Math.max(1, roundTo1(value.safeStock)),
    }

    const index = inventory.findIndex((item) => item.name === savedItem.name)
    if (index >= 0) {
      inventory[index] = savedItem
    } else {
      inventory.push(savedItem)
    }
  })

  if (!hasValidItem) {
    // 缓存里一条合法记录都没有，当作首次使用，重新写入默认库存
    const defaults = createDefaultInventory()
    saveInventory(defaults)
    return defaults
  }

  return inventory
}

// 入库累加：把一批食材的数量加到库存里（与 deductStock 的入参格式保持一致）
// 仓库里还没有的食材会自动新建一条，默认安全线 600（和常见食材保持一致）
export function addStock(items: IngredientConsumption[]): InventoryItem[] {
  const inventory = getInventory()

  items.forEach((item) => {
    const cleanName = item.name.trim()
    if (cleanName === '' || item.amount <= 0) {
      return // 名称或数量不合法的记录直接跳过
    }

    const target = inventory.find((stock) => stock.name === cleanName)
    if (target) {
      // 同名食材视为同一种库存，直接累加数量
      target.amount = roundTo1(target.amount + item.amount)
    } else {
      inventory.push({
        name: cleanName,
        amount: roundTo1(item.amount),
        unit: item.unit,
        safeStock: 600,
      })
    }
  })

  saveInventory(inventory)
  return inventory
}

// 手动盘点校准：把某种食材的库存直接改成实际清点出来的数量
// 与入库累加不同，这里以人工盘点结果为准，直接覆盖原数值
export function setStockAmount(name: string, amount: number): InventoryItem[] {
  const inventory = getInventory()
  const cleanName = name.trim()

  const target = inventory.find((item) => item.name === cleanName)
  if (target) {
    // 盘点数量不能为负数，小数保留一位和入库扣减保持一致
    target.amount = roundTo1(Math.max(0, amount))
    saveInventory(inventory)
  }

  return inventory
}

// 炒菜扣减：按菜谱消耗清单逐项减掉库存
// 库存不够时最多扣到 0，不会出现负数；未登记过的食材直接跳过
export function deductStock(ingredientsList: IngredientConsumption[]): InventoryItem[] {
  const inventory = getInventory()

  ingredientsList.forEach((ingredient) => {
    if (ingredient.amount <= 0) {
      return
    }

    const target = inventory.find((item) => item.name === ingredient.name)
    if (!target) {
      // 台账里没有这项食材，说明它不参与本演示的库存管理，跳过即可
      return
    }

    target.amount = roundTo1(Math.max(target.amount - ingredient.amount, 0))
  })

  saveInventory(inventory)
  return inventory
}

// 重置演示库存：恢复成首次进入时的默认数量和阈值，方便反复演示
export function resetInventory(): InventoryItem[] {
  const defaults = createDefaultInventory()
  saveInventory(defaults)
  return defaults
}

// 读取带预警状态的库存列表
// 低于安全线的食材排在最前面，其余保持默认顺序，页面直接渲染即可
export function getInventoryStatus(): InventoryStatusItem[] {
  const items: InventoryStatusItem[] = getInventory().map((item) => ({
    ...item,
    low: item.amount < item.safeStock,
  }))

  items.sort((a, b) => {
    // 先按“是否告急”分组：告急的永远排在前面
    if (a.low !== b.low) {
      return a.low ? -1 : 1
    }
    // 都告急时，剩余比例越低越靠前，方便先看到最缺的食材
    if (a.low && b.low) {
      return a.amount / a.safeStock - b.amount / b.safeStock
    }
    return 0
  })

  return items
}
