/**
 * 部署复测结论里「部署核对」那一项的名字约定（lib/lark-archive-retest deployCheckItems 生成）。
 * bug 表回写按名字开头认它（lib/lark-bug-retest-mark，aven 11-27）；有逐项改动的结论时它已并进每一项（lib/lark-deploy-changes），
 * 名字带上 DEPLOY_CHECK_FOLDED，私信不再单列（lib/lark-human-text sayRetestResult）。单独成文件：两边互相 import 会成环。
 */
export const DEPLOY_CHECK_ITEM_PREFIX = '部署核对'
export const DEPLOY_CHECK_FOLDED = '已并进各项改动'
export const isFoldedDeployCheck = (item) => String(item?.name || '').startsWith(DEPLOY_CHECK_ITEM_PREFIX) && String(item.name).includes(DEPLOY_CHECK_FOLDED)
