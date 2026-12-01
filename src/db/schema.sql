-- SuperSeagullSystem 数据层 schema
-- 一个库装所有账号的聊天记录；key / acl 在 config.json 里，不进库。

PRAGMA journal_mode = WAL;
PRAGMA synchronous  = NORMAL;
PRAGMA foreign_keys = OFF;
PRAGMA busy_timeout = 5000;

-- 账号：由 signin 扫码创建，number 是 QQ 号
CREATE TABLE IF NOT EXISTS account (
  number             TEXT PRIMARY KEY,                     -- QQ号 或 v:<slug>
  kind               TEXT    NOT NULL DEFAULT 'qq',        -- qq | virtual
  driver             TEXT    NOT NULL DEFAULT 'napcat',    -- 所属客户端兼容层（llbot | napcat | ...）
  alias              TEXT    NOT NULL DEFAULT '',
  state              TEXT    NOT NULL DEFAULT 'offline',  -- offline|online|need_login|rate_limited|disabled
  avatar             TEXT    NOT NULL DEFAULT '',         -- 本地头像（media id），虚拟账号必有，QQ 可选
  default_permission INTEGER NOT NULL DEFAULT 0,          -- signin 时播种，新会话继承
  port               INTEGER NOT NULL DEFAULT 0,          -- 该实例 NapCat WS 端口
  dir_key            TEXT    NOT NULL DEFAULT '',         -- accounts/ 下的目录名（运行中的实例占着目录，不能改名）
  state_since        INTEGER NOT NULL DEFAULT 0,          -- 进入当前状态的时间，status 用
  created_at         INTEGER NOT NULL DEFAULT 0
);

-- 会话：私聊 + 群共用一张表
CREATE TABLE IF NOT EXISTS conv (
  account                TEXT    NOT NULL,
  number                 TEXT    NOT NULL,                            -- 对方 QQ 号 或 群号
  type                   TEXT    NOT NULL,                            -- contact | group
  name                   TEXT    NOT NULL DEFAULT '',
  permission             INTEGER NOT NULL DEFAULT 0,                  -- 会话私有权限，和 key.permission 比大小
  last_date              INTEGER NOT NULL DEFAULT 0,                  -- 该会话最新一条的 recv_at，前端红点靠它
  max_media_bytes        INTEGER NOT NULL DEFAULT 0,                  -- 该会话最大可下载媒体总体积（字节，0=不限）
  max_single_media_bytes INTEGER NOT NULL DEFAULT 0,                  -- 该会话单个最大可下载文件体积（字节，0=默认64MB）
  PRIMARY KEY (account, number)
);

CREATE INDEX IF NOT EXISTS idx_conv_last ON conv(account, last_date DESC);

-- 消息：一条逻辑消息一行
-- id 只是内部插入序，用来在同一毫秒内保持稳定顺序，不对外暴露
CREATE TABLE IF NOT EXISTS msg (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  account     TEXT    NOT NULL,
  conv        TEXT    NOT NULL,
  dir         TEXT    NOT NULL,                           -- in | out
  kind        TEXT    NOT NULL,                           -- text|image|record|video|file|at|reply|system
  from_id     TEXT    NOT NULL DEFAULT '',
  from_name   TEXT    NOT NULL DEFAULT '',
  text        TEXT    NOT NULL DEFAULT '',                -- 渲染后的纯文本
  segments    TEXT    NOT NULL DEFAULT '[]',              -- OneBot 原始 segment 数组
  local_id    TEXT    NOT NULL DEFAULT '',                -- 对外统一消息 ID（假 ID m:<id> 或已有真 ID）
  message_id  TEXT    NOT NULL DEFAULT '',                -- 真实平台消息 ID（OneBot message_id，延迟回填）
  platform_ts INTEGER NOT NULL DEFAULT 0,                 -- 平台时间，只用于显示
  recv_at     INTEGER NOT NULL,                           -- 服务端时间，水位基准，强制单调
  state       TEXT    NOT NULL DEFAULT 'sent'             -- sent | queued | failed | recalled
);

-- get(date) 的水位查询：conv 为 null 时走这条
CREATE INDEX IF NOT EXISTS idx_msg_water ON msg(account, recv_at, id);
-- get 指定会话时走这条
CREATE INDEX IF NOT EXISTS idx_msg_conv  ON msg(account, conv, recv_at, id);

-- 好友申请 / 加群申请与邀请
CREATE TABLE IF NOT EXISTS request (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  account      TEXT    NOT NULL,
  request_type TEXT    NOT NULL,                           -- friend | group
  sub_type     TEXT    NOT NULL DEFAULT '',                -- '' (friend) | add | invite
  flag         TEXT    NOT NULL,                           -- OneBot 请求唯一标识
  user_id      TEXT    NOT NULL DEFAULT '',                -- 申请人 QQ 号
  group_id     TEXT    NOT NULL DEFAULT '',                -- 群号（仅 group 有）
  invitor_id   TEXT    NOT NULL DEFAULT '',                -- 邀请人 QQ 号（仅 invite 可能有）
  comment      TEXT    NOT NULL DEFAULT '',                -- 验证消息 / 附言
  state        TEXT    NOT NULL DEFAULT 'pending',         -- pending | approved | rejected
  reason       TEXT    NOT NULL DEFAULT '',                -- 拒绝理由 / 备注
  platform_ts  INTEGER NOT NULL DEFAULT 0,                 -- 平台事件时间 (ms)
  created_at   INTEGER NOT NULL,                           -- 入库时间 (ms)
  handled_at   INTEGER NOT NULL DEFAULT 0,                 -- 处理时间 (ms)
  UNIQUE(account, flag)
);

CREATE INDEX IF NOT EXISTS idx_request_acc ON request(account, state, created_at DESC);

-- 合并转发缓存：收到 forward 消息时自动拉取并落库，防止平台过期
CREATE TABLE IF NOT EXISTS forward_msg (
  id         TEXT    NOT NULL,
  account    TEXT    NOT NULL,
  messages   TEXT    NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (account, id)
);

-- 本地虚拟群（成员可以是虚拟账号，也可以是本机已接入的 QQ 账号）
CREATE TABLE IF NOT EXISTS vgroup (
  id         TEXT    PRIMARY KEY,                    -- vg:<slug>
  name       TEXT    NOT NULL DEFAULT '',
  owner      TEXT    NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS vgroup_member (
  group_id   TEXT    NOT NULL,
  account    TEXT    NOT NULL,
  role       TEXT    NOT NULL DEFAULT 'member',      -- owner | admin | member
  card       TEXT    NOT NULL DEFAULT '',
  joined_at  INTEGER NOT NULL,
  PRIMARY KEY (group_id, account)
);

CREATE TABLE IF NOT EXISTS vgroup_notice (
  id         TEXT    PRIMARY KEY,
  group_id   TEXT    NOT NULL,
  sender     TEXT    NOT NULL,
  content    TEXT    NOT NULL,
  pinned     INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- 会话媒体落盘记账：用于按会话总体积配额 FIFO 淘汰最旧文件，且不误删被其他会话/头像引用的共享文件
CREATE TABLE IF NOT EXISTS conv_media (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  account    TEXT    NOT NULL,
  conv       TEXT    NOT NULL,
  media_id   TEXT    NOT NULL,
  size       INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_conv_media_fifo ON conv_media(account, conv, created_at ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_conv_media_mid  ON conv_media(media_id);
