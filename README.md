# SuperSeagullSystem

QQ 中间层：把 QQ 账号接进来，聊天记录落一个本地库，对外暴露一套统一接口。
终端（复刻的 S4U 界面、QQ 机器人、随便什么）都连它，多个终端可以同时用一个账号。

> 设计灵感来自《S4U: 都市朋克2011与爱的重拳》。  
> 几乎全部代码来自 gemini 4 neon，人类参与幅度较小。

```
终端 A ─┐                                     ┌─> NeroNet (自动多开 QQ)
终端 B ─┼──> 数据层 ──> QQ_bot/CompatibilityLayer ─┼─> NapCat / Yogurt (按需启用)
终端 C ─┘      │                              └─> 虚拟账号 (v:<slug>)
               ├──> data.sqlite
               └──> media/ (图片/语音/文件本地落盘)
```

数据层是唯一持有协议端连接的一方。终端不碰底层协议端，多客户端与多账号路由在内部完成。

## 快速开始

要求：Windows、Node ≥ 22.5（用内置 `node:sqlite`）、一份 QQ NT 安装。

```powershell
pnpm install
# 如果报 ERR_PNPM_IGNORED_BUILDS：
pnpm approve-builds esbuild

# 方式一：命令行启动
pnpm start

# 方式二：双击 start.bat（若未启动则拉起服务并自动打开管理台）
```

启动后：
- RPC 接口：`POST http://127.0.0.1:3100/rpc`
- 网页管理台：`GET http://127.0.0.1:3100/`（[admin.html](admin.html)，自动注入本机 key，支持账号管理、扫码登录、虚拟账号、好友/加群审批）
- 媒体文件访问：`GET http://127.0.0.1:3100/media/<id>`

### 多客户端兼容层（`QQ_bot/CompatibilityLayer/`）

每个驱动文件顶部硬编码 `const ENABLED = true / false;` 并导出 `getEnable()`。启动时宿主扫描目录，只初始化 `getEnable() === true` 的驱动：

- `NeroNet.ts`（默认启用）：自动发现本机所有已登录的桌面 QQ（支持 QQ 官方多开），为每个 QQ 分配独立数据目录与互不冲突的端口组（WS / WebUI / HTTP / Health），统一接入连接池。
- `NapCat.ts` / `Yogurt.ts` / `NeroNetDocker.ts`（默认关闭）：需要时将对应文件开头的 `ENABLED` 改为 `true` 即可启用。

### 配置

`config.json`：

```json
{
  "port": 3100,
  "napcat": {
    "shellPath": "E:/path/to/NapCat.Shell",
    "qqPath": "D:/path/to/QQ",
    "portBase": 3001,
    "heartInterval": 30000,
    "qrTimeoutMs": 600000
  },
  "keys": [
    { "id": "dev", "secret": "dev-secret-change-me", "permission": 10 }
  ],
  "acl": [
    { "key": "dev", "account": "*", "conv": "*" }
  ]
}
```

- `keys` 是终端凭据与权限。请求里的 `key` 写成 `"<id>:<secret>"`，`permission` 为该 key 的权限值。
- `acl` 控制每个终端能访问哪些账号/会话：`{key, account, conv}`，`account` / `conv` 都可以是 `*`；门禁判定为「命中 `acl` 规则且 `key.permission >= 会话.permission`」。
- `qqPath` 不填会去注册表找已安装的 QQ。
- 改完配置要重启。

## 接口

全部走一个端点，POST JSON：

```jsonc
POST /rpc
{ "key": "dev:dev-secret-change-me", "f": "list_account", "p": {} }
```

成功 `{"ok":true,"data":...}`，失败 `{"ok":false,"error":{"code":"...","message":"..."}}`。

**每个请求都必须带 `key`，没有例外。**

### list_account

```jsonc
{"f":"list_account"}
→ [{"number":"100000001","alias":"昵称","state":"online","kind":"qq"}]
```

`state`：`online` / `offline` / `need_login` / `rate_limited` / `disabled`。`kind`：`qq` 或 `virtual`。

### list_enable_client

列出当前所有 `getEnable() === true` 的兼容层客户端：

```jsonc
{"f":"list_enable_client"}
→ [{"name":"neronet","label":"NeroNet (OneBot 11 · 自动多开)","supports_signin":false}]
```

### delete_account

删除一个账号（支持 QQ 账号与虚拟账号）：停止其运行中的客户端实例、清理本地账号目录，并删除数据库中该账号的 `msg` / `conv` / `request` / `account` 记录。

```jsonc
{"f":"delete_account","p":{"account":"100000001"}}
→ {"ok":true,"account":"100000001","dir_removed":true}
```

### list_conversation

```jsonc
{"f":"list_conversation","p":{"account":"100000001"}}
→ [{"type":"contact","name":"示例好友","number":"100000002","permission":10,"last_date":0}]
```

`type` 是 `contact` 或 `group`。只返回这个 key 有权限的会话。
**不带最后一条消息内容**，只带 `last_date`——末条内容由终端自己 `get`。

### get

```jsonc
{"f":"get","p":{"account":"100000001","conversation_number":"200000001","date":null}}
→ {"messages":[
     {"date":1793362012714,"platform_ts":1793362012000,"conv":"200000001","dir":"in","kind":"image",
      "from":"706914715","from_name":"那片橘子海","text":"[图片]",
      "message_id":"12345678","reply_to":"12345600","mentions":["100000001"],
      "forwards":["fwd_id"],"media":[{"type":"image","id":"...png","url":null}]}
   ]}
```

- `conversation_number` 传 `null`：所有有权限的会话混排
- `date` 传 `null`：全部返回
- `date` 传上次拿到的最后一条的 `date`：只返回之后的（`date` 水位逻辑不变）
- `platform_ts`：消息真实发送时间戳（毫秒），用于前端展示时间，不影响 `date` 水位
- `message_id`：平台消息 ID（或新发消息的代理假 ID `m:<id>`），可直接用于撤回（`delete_msg`）、表情回应（`set_msg_emoji_like`）或引用回复
- `reply_to` / `mentions` / `forwards`：若消息含引用回复、`@` 某人或合并转发，自动拆出便于终端直接渲染

`recv_at` 在库里是**账号内严格递增**的，所以 `> date` 既不漏（同毫秒没有平局）也不重复返回。
终端只要存住最后一条的 `date`，就是自己的水位，不需要任何去重逻辑。

### send

支持两种写法——**`segments` 数组**（推荐，支持引用回复、`@` 某人、图文混排、发视频）或单段简写（`current_type` + `current`）：

```jsonc
// 方式 1：segments 数组（同时支持扁平写法与标准 OneBot {type, data} 写法）
{"f":"send","p":{
  "account":"100000001",
  "conversation_number":"200000001",
  "segments":[
    {"type":"reply","id":"12345678"},
    {"type":"at","qq":"100000002"},
    {"type":"text","text":" 收到，马上处理"},
    {"type":"image","file":"E:/pic/demo.png"}
  ]
}}
→ {"state":"sent"}

// 方式 2：单段简写（可选附带 reply_to / at）
{"f":"send","p":{
  "account":"100000001",
  "conversation_number":"200000001",
  "current_type":"video",
  "current":"E:/video/demo.mp4"
}}
→ {"state":"sent"}
```

`current_type` / `segments[].type` 支持 `text` / `image` / `record` / `file` / `video` / `at` / `reply` / `face`（别名 `img`、`picture`、`voice`、`audio`）。
文件类直接给本地路径、URL 或 `base64://`，本地路径会自动转成 `file:///`。

收到的图片、语音、视频、群文件、私聊文件会在后台通过 `get_image` / `get_record` / `get_group_file_url` / `get_private_file_url` 自动落盘到 `media/`（单文件上限 64 MB），并把本地 ID 写回 `segments[].data.local`，之后可通过 `GET /media/<local>` 访问。

返回 `{"state":"sent","message_id":"m:<id>"}`（发出成功后立即乐观落库，同账号的其他终端立刻可通过 `get()` 看到，真实平台 `message_id` 由回声或历史补拉原地回填；当拿着假 ID `m:<id>` 调引用回复、`delete_msg` 或 `set_msg_emoji_like` 且尚未回填时，会自动拉取历史重试一次、失败则等 3 秒再试一次）。实例不在线时如实返回 `{"state":"failed"}`。

### delete_msg

撤回指定消息，并同步把本地 `msg.state` 标记为 `recalled`：

```jsonc
{"f":"delete_msg","p":{"account":"100000001","message_id":"12345678"}}
→ {"ok":true,"account":"100000001","message_id":"12345678"}
```

### get_forward_msg

查看合并转发详情。收到合并转发时后台会自动拉取并缓存到本地 `forward_msg` 表；调用本接口优先读本地缓存，未缓存时现拉并落库：

```jsonc
{"f":"get_forward_msg","p":{"account":"100000001","forward_id":"..."}}
→ {"id":"...","cached":true,"messages":[...]}
```

### sync_history

主动补拉单个会话的最近历史消息并按 `message_id` 去重入库（此外，账号上线后后台也会自动执行分段慢速补拉：先扫前 10 个活跃会话间隔 1s，再全量补拉间隔 30s）：

```jsonc
{"f":"sync_history","p":{"account":"100000001","conversation_number":"200000001","count":20}}
→ {"ok":true,"account":"100000001","conversation_number":"200000001","fetched":20,"inserted":3}
```

### set_permission

修改会话权限或账号默认权限。规则：调起者 key 权限 `a` 必须**严格大于**目标当前权限（`a > current`），且新权限须为非负整数且最高只能设到 `a - 1`：

```jsonc
// 修改单个会话权限
{"f":"set_permission","p":{"account":"100000001","conversation_number":"200000001","permission":5}}
→ {"ok":true,"target":"conv","account":"100000001","conversation_number":"200000001","old_permission":0,"permission":5}

// 省略 conversation_number 则修改该账号的 default_permission
{"f":"set_permission","p":{"account":"100000001","permission":5}}
→ {"ok":true,"target":"account","account":"100000001","old_permission":0,"permission":5}
```

### set_conv_media_limit

控制单个聊天的本地媒体落盘体积上限（可在 `admin.html` 的会话列表中可视化设置）：

- `max_media_bytes`：该聊天的**最大可下载媒体总体积**（单位字节，`0` 表示不限制）。超额时按时间从早到晚（FIFO）淘汰旧媒体；若该文件不再被其他聊天或头像引用，则自动删除磁盘物理文件；被淘汰的旧文件重启后不会重新补下载。
- `max_single_media_bytes`：该聊天的**单个最大可下载文件体积**（单位字节，`0` 表示沿用全局默认 5 GB）。单文件超限时跳过落盘、保留原始引用。
- **新建会话默认值**：新加的群聊（`type = 'group'`）默认自动设为 `100 MB` 总限额 / `3 MB` 单文件上限；私聊（`type = 'contact'`）默认 `0 / 0`（总容量不限，单文件上限 5 GB）。已存在会话同步时不会覆盖已有配置。

```jsonc
// 例如：把群 200000001 限制为总缓存 100 MB、单文件最大 10 MB
{"f":"set_conv_media_limit","p":{
  "account":"100000001",
  "conversation_number":"200000001",
  "max_media_bytes":104857600,
  "max_single_media_bytes":10485760
}}
→ {"ok":true,"account":"100000001","conversation_number":"200000001","max_media_bytes":104857600,"max_single_media_bytes":10485760,"current_bytes":0,"evicted":0}
```

### send_friend_request

发起本地好友申请（支持虚拟↔虚拟、虚拟→本机 QQ、本机 QQ→虚拟、以及虚拟号给自己加好友）：

```jsonc
{"f":"send_friend_request","p":{"account":"v:assistant","target_account":"100000001","comment":"你好，我是本地助手"}}
→ {"ok":true,"id":3,"from":"v:assistant","to":"100000001","flag":"local:v:assistant:100000001:...","state":"pending"}
```

目标账号可在 `list_request` 中看到该申请，调用 `handle_request` 同意后自动为双方建立好友会话（虚拟号自身也可调用 `handle_request`、`get_stranger_info`、`send_poke`、`delete_msg`）。

### list_request

查询好友申请、加群申请及邀请入群记录：

```jsonc
{"f":"list_request","p":{"account":"100000001","state":"pending","request_type":"group","limit":100}}
→ [{
     "id": 1,
     "account": "100000001",
     "request_type": "group",
     "sub_type": "add",
     "flag": "1700000002_...",
     "user_id": "90002",
     "group_id": "80001",
     "invitor_id": "",
     "comment": "申请入群",
     "state": "pending",
     "reason": "",
     "platform_ts": 1700000002000,
     "created_at": 1700000002100,
     "handled_at": 0
   }]
```

- `account`：可选，省略则查全部账号
- `state`：可选，`pending`（默认）/ `approved` / `rejected` / `all`
- `request_type`：可选，`friend` / `group`
- `limit`：可选，默认 100，最大 500

### handle_request

审批好友申请或加群申请/邀请：

```jsonc
// 推荐：直接传 list_request 返回的 id
{"f":"handle_request","p":{"id":1,"approve":true}}
→ {"ok":true,"id":1,"account":"100000001","flag":"...","request_type":"group","state":"approved"}

// 拒绝加群申请并附理由
{"f":"handle_request","p":{"id":1,"approve":false,"reason":"人数已满"}}

// 也支持直接传 account + flag + request_type
{"f":"handle_request","p":{"account":"100000001","flag":"...","request_type":"friend","approve":true,"remark":"好友备注"}}
```

- `approve`：必填，布尔值（`true` 同意 / `false` 拒绝）
- `reason`：可选，拒绝加群时的理由
- `remark`：可选，同意好友时的备注
- 已处理过的请求再次调用返回 `ALREADY_HANDLED`

### set_profile_picture

修改账号头像（支持 `base64://...`、`data:image/...` 或本地路径）。本地头像立即生效，若底层协议端支持 `set_qq_avatar` 则同步推送到平台（NeroNet v2.0.0 暂不支持同步改 QQ 头像，仅本地生效）：

```jsonc
{"f":"set_profile_picture","p":{"account":"100000001","image":"base64://..."}}
→ {"avatar":"<media_id>","applied_to_platform":false}
```

### create_virtual_account / list_virtual_account

创建和列举本地虚拟账号（`number` 格式为 `v:<slug>`）。虚拟账号之间、以及虚拟账号与本机已接入的 QQ 账号之间均可在超级海鸥本地直接互通（仅写本地库，不经外部 QQ 服务器）：

```jsonc
{"f":"create_virtual_account","p":{"name":"assistant","alias":"本地助手"}}
→ {"number":"v:assistant","alias":"本地助手","kind":"virtual"}

{"f":"list_virtual_account"}
→ [{"number":"v:assistant","alias":"本地助手","state":"online","kind":"virtual"}]
```

### 本地虚拟群（`create_virtual_group` / `list_virtual_group` / `invite_virtual_group` / `send_group_request`）

虚拟账号与本机已接入的 QQ 账号都可以建虚拟群（`group_id` 格式 `vg:<slug>`）、拉人、申请加群与审批，并完整兼容 `send`、`get`、`delete_msg`、`get_group_info`、`get_group_member_list`、`get_group_member_info`、`set_group_leave`、`get_group_notice`、`send_group_notice`、`del_group_notice`：

```jsonc
// 建虚拟群（群主与 members 均可混放虚拟号和本机 QQ 号）
{"f":"create_virtual_group","p":{"account":"v:assistant","name":"devteam","alias":"开发群","members":["100000001","v:bob"]}}
→ {"group_id":"vg:devteam","name":"开发群","owner":"v:assistant","members":["v:assistant","100000001","v:bob"]}

// 列出所有本地虚拟群
{"f":"list_virtual_group"}

// 拉人进虚拟群（require_approval: true 时发邀请待对方 handle_request 同意，默认直接拉入）
{"f":"invite_virtual_group","p":{"account":"v:assistant","group_id":"vg:devteam","members":["v:alice"],"require_approval":false}}

// 申请加入虚拟群（会在群主 request 表生成 pending 申请，群主调 handle_request 审批）
{"f":"send_group_request","p":{"account":"v:alice","group_id":"vg:devteam","comment":"申请入群"}}
```

### 联系人 / 资料

```jsonc
// 查任意 QQ 号昵称与资料
{"f":"get_stranger_info","p":{"account":"100000001","user_id":100000002,"no_cache":false}}

// 查群资料
{"f":"get_group_info","p":{"account":"100000001","group_id":200000001,"no_cache":false}}

// 查群成员列表
{"f":"get_group_member_list","p":{"account":"100000001","group_id":200000001,"no_cache":false}}

// 查单个群成员资料（含群名片）
{"f":"get_group_member_info","p":{"account":"100000001","group_id":200000001,"user_id":100000002,"no_cache":false}}
```

### 互动（戳一戳 / 表情回应）

```jsonc
// 戳一戳好友（不传 group_id）或群成员（传 group_id）
{"f":"send_poke","p":{"account":"100000001","user_id":100000002,"group_id":200000001}}
→ {"ok":true,"user_id":100000002,"group_id":200000001}

// 给消息贴/取消表情回应（set 默认 true）
{"f":"set_msg_emoji_like","p":{"account":"100000001","message_id":123456,"emoji_id":"76","set":true}}
→ {"ok":true,"message_id":123456,"emoji_id":"76","set":true}
```

### 退群

```jsonc
// 退出指定群，并同步清理本地 conv 表记录
{"f":"set_group_leave","p":{"account":"100000001","group_id":200000001}}
→ {"ok":true,"account":"100000001","group_id":200000001}
```

### 群公告

```jsonc
// 查群公告列表（count 可选 1~50）
{"f":"get_group_notice","p":{"account":"100000001","group_id":200000001,"count":20}}

// 发布群公告（需管理员权限；支持 pinned / send_to_new_members / is_show_edit_card / tip_window_type / confirm_required）
{"f":"send_group_notice","p":{"account":"100000001","group_id":200000001,"content":"公告正文","pinned":0}}

// 删除群公告（需管理员权限）
{"f":"del_group_notice","p":{"account":"100000001","group_id":200000001,"notice_id":"..."}}
```

### QQ 空间

```jsonc
// 发表说说（images 最多 9 张，支持 base64:// / http(s):// / file:// / 本地路径；ugc_right: 1所有人/4好友/16指定可见/64仅自己/128指定不可见）
{"f":"send_qzone_msg","p":{"account":"100000001","content":"今日打卡","images":[],"ugc_right":1}}

// 删除自己的说说
{"f":"delete_qzone_msg","p":{"account":"100000001","tid":"..."}}

// 说说列表（target_uin 省略查自己，pos 默认 0，num 1~40）
{"f":"get_qzone_msg_list","p":{"account":"100000001","target_uin":100000002,"pos":0,"num":20}}

// 说说详情与评论
{"f":"get_qzone_msg_detail","p":{"account":"100000001","tid":"...","target_uin":100000002,"pos":0,"num":20}}

// 修改自己说说的可见权限
{"f":"set_qzone_msg_right","p":{"account":"100000001","tid":"...","ugc_right":64}}
```

### get_profile_picture

```jsonc
{"f":"get_profile_picture","p":{"account":"100000001","friend_qq_number":"200000001"}}
→ {"image":"data:image/jpeg;base64,..."}
```

好友和群都支持。**NapCat 不返回头像**（`get_stranger_info` / `get_group_info` /
`get_friend_list` / `get_login_info` 里都没有 avatar 字段），所以只能走 QQ 公共头像 CDN，
数据层取回来转成 data URL —— 终端直接塞 `img.src`，不用管跨域和网络。

- 群：`https://p.qlogo.cn/gh/<群号>/<群号>/640`
- 好友：`https://q1.qlogo.cn/g?b=qq&nk=<qq>&s=640`
- 一小时内存缓存，最多 300 条
- 取不到返回 `image: null`，终端自己退回占位图
- 权限：如果是已知会话要过门禁；不在会话表里的号取的是公共 CDN 图片，不拦

### status

```jsonc
{"f":"status","p":{"account":"100000001"}}
→ {"state":"online","since":1793361953783}
```

### signin / signin_poll / kill_signin

二维码和任何账号都无关——**谁扫谁就是这个实例的号**。

```jsonc
// client 可选，默认 "auto" 自动挑选第一个启用且支持扫码的客户端
{"f":"signin","p":{"client":"auto"}}
→ {"QRcode":"data:image/png;base64,...","signin_id":"8337337c54a6","client":"napcat"}
```

`signin` 会复制 QQ 和 NapCat 目录、拉起实例、等二维码出来才返回，第一次可能要几十秒。

```jsonc
{"f":"signin_poll","p":{"signin_id":"8337337c54a6"}}
→ {"state":"waiting"}
→ {"state":"ok","qq_number":"100000001"}
→ {"state":"timeout"}
→ {"state":"error","detail":"..."}
→ {"state":"duplicate"}
```

`duplicate` 只在**该号此刻已经有一个活着的实例**时出现；如果目录存在但实例没跑，那是重新登录，正常放行。

```jsonc
{"f":"kill_signin","p":{"signin_id":"8337337c54a6"}} → {"ok":true}
```

只在 `waiting` 状态可杀。

## 账号管理

账号的**本体是文件夹**，不是数据库。数据库只是它的索引。

```
accounts/
  acc-3001/            ← 目录名用端口，不用 QQ 号
    account.json       ← QQ 号、端口、WS token、权限种子
    qq/                ← 一份完整复制的 QQ（实测 2.8 GB）
    napcat/            ← 一份复制的 NapCat.Shell（91 MB）
    logs/console.log   ← NapCat 控制台输出
```

目录名为什么不用 QQ 号：登录前不知道 QQ 号，而运行中的实例占着目录里的文件，Windows 下改不了名。所以用 `acc-<端口>`，QQ 号记在 `account.json` 和 `account.dir_key` 里。

**加一个号**：调 `signin`，把返回的二维码扫了，然后轮询 `signin_poll`。

**重启不用再扫码**：启动时会对账 `accounts/*/account.json`，把库里的账号补回来，然后用 `-q <qq>` 快速登录拉起实例。

**删一个号**：删掉 `accounts/<dirKey>/`，再清掉库里的 `account` / `conv` / `msg` 行。

## 数据结构

```sql
account(number PK, kind, driver, alias, state, avatar, default_permission, port, dir_key, state_since, created_at)
conv(account, number, type, name, permission, last_date, PK(account,number))
msg(id, account, conv, dir, kind, from_id, from_name, text, segments, message_id, platform_ts, recv_at, state)
request(id, account, request_type, sub_type, flag, user_id, group_id, invitor_id, comment, state, reason, platform_ts, created_at, handled_at)
forward_msg(id, account, messages, created_at, PK(account,id))
```

`msg.segments` 存 OneBot 原始 segment 数组，`msg.text` 存渲染后的纯文本（`[图片]` `[语音]` 这类占位）。
改模型的时候不用重爬。

`conv.permission` 是会话的私有权限，signin 时被播种成**发起这次扫码的终端的权限**；
后来新建的会话继承 `account.default_permission`。

## 踩过的坑（都是真机才发现的）

| 现象 | 真相 |
|---|---|
| `-q` 快速登录不生效 | 启动器不转发参数。NapCat 读的是 **QQ 进程的 `process.argv`**，得在 `loadNapCat.js` import 前塞进去 |
| `/event` 连不上 | NapCat 的 WS **服务端只认根路径**，`/api` + `/event` 是客户端模式的分法。改成单连接同时收发 |
| 要不要重启才能生效端口 | 不要。NapCat 登录后会自己把 `onebot11.json` 复制成 `onebot11_<qq>.json`，端口/token/`reportSelfMessage` 全继承 |
| 二维码从哪来 | 不用解析 ANSI、不用编码 PNG。它直接存 `cache/qrcode.png`，读文件就行，而且每 2 分钟自动刷新 |
| 需不需要管理员 | **不需要**（`launcher.bat` 里那个 `net session` 检查误导人） |
| 自己发的消息会不会双份 | 不会。只认 `message_sent` 那一路，另外挡掉 `post_type=message && user_id=self_id` |

`reportSelfMessage: true` 必须在 `onebot11.json` 里打开，否则自己发的消息根本不会推给 WS。

## 已知限制

- **没有推送**：终端靠轮询 `get(date)`。数据层的 `date` 水位设计让轮询成本很低，但确实是拉模式。
- **2.8 GB/号**：每个号复制一份完整 QQ。多账号成本高，没有做模板复用。
- **只监听 `127.0.0.1`**：跨机要自己套一层隧道，别端口映射到公网。
- **key 明文存在 `config.json`**：自用够，接第三方前要换成哈希。
- **`conv.permission` 没有接口可改**：要单独调整某个会话的权限只能直接改库。
- **一个 QQ 号同时只有一个客户端在线**：NapCat 会接管这台机器上的 QQ。

## 目录结构

```
src/
  main.ts            入口：读配置 → 建库 → 对账 → 拉实例 → 起 HTTP
  config.ts          config.json 解析
  server.ts          POST /rpc
  auth.ts            每请求校验 key
  perm.ts            acl 查询 + 比大小
  outbound.ts        current_type/current → OneBot segment
  api/               8 个接口
  db/                schema + account/conv/msg
  napcat/
    client.ts        单条 WS，echo 配对 + 事件分发 + 重连
    manager.ts       多账号连接池，实现 Sender
    ingest.ts        事件落库
    boot.ts          拉起已入库账号的实例（-q 快速登录）
    launch.ts        目录布局 / onebot11 配置 / 启动命令
  signin/
    state.ts         signin 状态机
    provision.ts     复制目录、拉实例、取二维码
    registry.ts      目录扫描、残留清理、启动对账
    qr.ts            ANSI 点阵兜底解析 + PNG 渲染
temp/                一次性脚本和测试，不进交付
```

## 测试

```powershell
pnpm -s all        # typecheck + 全部四套
```

| 套件 | 内容 | 项数 |
|---|---|---|
| `smoke` | 鉴权、权限过滤、`date` 水位边界、账号隔离 | 20 |
| `integration` | 假 NapCat 起真 WS，跑通登录→同步→收发→掉线 | 16 |
| `compat` | 兼容层加载、多客户端路由、NeroNet/Yogurt、删除账号、收发文件/语音、好友/加群审批 | 8 |
| `launcher` | 目录布局、配置生成、启动命令拼接 | 10 |
| `qr` | ANSI 点阵解析、PNG 渲染 | 8 |

`pnpm -s mock` 起一个假 NapCat（`/api` + `/event` + 根路径），不装 QQ 也能手动调接口。

## 许可与免责声明

本项目基于 [MIT License](./LICENSE) 开源。

本项目仅供学习与个人本地自动化工具开发使用，QQ 及第三方协议端（NeroNet / NapCat / Yogurt 等）的使用受各自服务条款约束，请遵守相关平台规范，账号风险与风控后果自负。
