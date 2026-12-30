# API 与文件命名口径

本地服务默认地址：`http://127.0.0.1:8765`。所有接口均在本机 HTTP 服务上提供，除标注 CORS 的油猴入口外，仅供本地页面调用。

## 一、媒体与基础数据

| 接口 | 说明 |
|---|---|
| `GET /api/items?mode=rec\|new\|liked\|fav\|history\|author\|search` | 分页取作品（带作者资料与文件名），支持 `offset`、`sort`、`dir`、`coll`、`scope` |
| `GET /api/items?id=<视频id>` | 按 id 取单条，用于播放页刷新恢复 |
| `GET /api/search?q=` | 一次返回作品 + 作者两类命中与总数 |
| `GET /api/authors`、`GET /api/me`、`GET /api/following`、`GET /api/stats` | 作者列表、个人主页统计、关注列表、库统计 |
| `GET /media/<id>` | 视频流，支持 Range/206 |
| `GET /thumb/<id>` | 封面帧（ffmpeg 抽帧缓存，失败返回占位图） |
| `GET /avatar/<名字>`、`GET /bg/<文件名>` | 本地缓存头像与主页背景图 |
| `GET /dyimg?u=`、`GET /dyvid?u=` | 图床图片 / 视频直链本地代理（带 Referer，视频透传 Range） |
| `GET /variant/<视频id>/<版本key>.mp4` | 播放转码档或弹幕版（支持 Range） |

## 二、标记、分类与整理

| 接口 | 说明 |
|---|---|
| `POST /api/fav`、`/api/like`、`/api/follow` | 本地收藏 / 点赞 / 关注 |
| `GET\|POST /api/collections`、`POST /api/coll/set`、`GET /api/coll/of` | 自定义收藏夹与归档 |
| `GET\|POST /api/order`、`POST /api/order/pin` | 拖拽排序与置顶 |
| `POST /api/move`、`POST /api/move/pure` | 批量移档（作品 / 纯图），文件移动进目标作者目录 |
| `POST /api/del`、`POST /api/del/batch` | 删除作品（文件进系统回收站，同步清索引与标记） |
| `POST /api/open-folder` | 在资源管理器中定位并选中文件（只接收库 id，不接收路径） |
| `GET\|POST /api/history`、`POST /api/history/clear` | 观看进度续播与清空 |
| `POST /api/profile/edit`、`POST /api/reparse` | 人工补全资料、按文件名重算作者身份 |
| `POST /api/author/links`、`GET /api/author/same` | 同人异号关联与同源作者发现 |

## 三、扫描与配置

| 接口 | 说明 |
|---|---|
| `GET /api/roots`、`GET /api/roots/used` | 数据源目录与占用情况 |
| `GET\|POST /api/scan`、`GET /api/progress` | 触发增量/全量扫描、查询进度 |
| `POST /api/prune` | 清理磁盘已不存在的记录、缩略图与失效软链接 |
| `GET\|POST /api/dlcfg` | 查询/保存下载根目录、清晰度、合成开关与展示开关 |

## 四、在线抓取与下载归档

| 接口 | 说明 |
|---|---|
| `GET /api/dy/state`、`GET /api/dy/search`、`GET /api/dy/apply` | 抓取状态、搜作者、应用资料 |
| `GET\|POST /api/dy/batch`、`POST /api/dy/stop`、`GET /api/dy/review` | 批量补全（支持 `channel=visitor\|login`）与待细查列表 |
| `GET /api/dy/posts?author=&cursor=` | 作者线上作品列表 |
| `GET /api/dy/has?aweme_id=`、`GET /api/dy/preview?aweme_id=` | 本地是否已有该作品 / 图文素材预览（CORS） |
| `POST /api/dy/download`、`GET /api/dy/download?id=` | 启动下载/本地归档任务并轮询进度 |
| `POST /api/dy/import` | 油猴一键归档入口（CORS），支持 `aweme_id` 或作品链接 |
| `POST /api/album/reorder`、`GET /api/album/mix?id=` | 图文素材排序/删减与后台合成状态 |
| `GET /api/presence/open` | 本地库当前打开的作者页（供油猴「投给」使用） |

## 五、直播录制、弹幕与转码

| 接口 | 说明 |
|---|---|
| `GET /api/live/probe?web_rid=` | 匿名探测直播间信息与可用清晰度（CORS，不依赖登录） |
| `POST /api/live/start`、`GET /api/live/status?id=`、`POST /api/live/stop` | 开始/轮询/停止直播录制，可选同步录弹幕并自动归档 |
| `GET /api/danmaku?id=` | 读取同目录 `_弹幕.txt` |
| `POST\|GET /api/danmaku/export` | 按样式与目标分辨率烧录 ASS 弹幕版并轮询进度 |
| `POST\|GET /api/transcode` | 转码压缩出 `_转码<res>.mp4` 并轮询进度 |
| `GET /api/variants?id=`、`POST /api/variant/del` | 列出/删除版本（删除进回收站） |

## 六、以图搜库（需对接 Drecall）

| 接口 | 说明 |
|---|---|
| `POST /api/frame/search` | 截图 / 拖图 / 抽帧 + 可选关键词的组合检索 |
| `GET /api/frame/res?token=` | 按 token 取回最近一次识别结果 |

## 七、文件命名口径

入库与归档依赖文件名中的结构化信息，改动前请了解以下约定：

- 下载归档统一落盘为：`下载根/<抖音号>/<抖音号>_<昵称>_<作品短码>_<话题/文案>.<ext>`。
- 图文素材同前缀编号：`..._1.jpg`、`..._2.jpg`、`..._bgm.mp3`，可选 `...（合成）.mp4`。
- Windows 非法字符 `\ / : * ? " < > |` 及控制符**一律替换为空格**，连续空白合并，去首尾空格与点；**点号本身保留**（如抖音号 `kk6.25` 落盘仍是 `kk6.25`）。
- 文件时间保持原样，不修改创建/修改时间；作品发布时间记在数据库 `ntime` 列。
- 作者身份以**抖音号**为准而非昵称；文件名首段（作者号）不要手工改写，人工归属请用页面「移档」，系统会标记 `manual=1` 防止被扫描覆盖。
- 判重口径为「作品 id + 内容哈希」，重复下载不会重复入库。

> 提示：本表列出主要接口，具体请求体与字段请以 `app.py` 中对应的路由处理为准。
