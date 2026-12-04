/**
 * 前后端共用的数据形状。
 *
 * 单独放一个文件是为了让页面能 import 它，又不会把 store.ts 里的 node:fs 拖进浏览器构建。
 */

/** 一条随手记。id = `${date}:${行号}`，删除时用它定位文件里的那一行。 */
export interface Note {
  id: string
  /** YYYY-MM-DD，本地日期 */
  date: string
  /** HH:mm，本地时间 */
  time: string
  /** 多行内容用 \n 连接 */
  text: string
}
