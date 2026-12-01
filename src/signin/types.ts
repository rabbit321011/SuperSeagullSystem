/** signin 的可替换实现边界：状态机只认这组接口，真实现和测试假实现都插在这里 */

export interface LaunchRequest {
  /** 临时目录名，登录成功后会被改名成 QQ 号 */
  dirKey: string;
  /** 该实例的 NapCat WS 端口 */
  port: number;
  wsToken: string;
  /** 二维码最长等多久（毫秒），过期前拿不到就 timeout */
  qrTimeoutMs: number;
  onLog?: (line: string) => void;
}

export interface ProvisionedInstance {
  /** data:image/png;base64,... */
  qrcode: string;
  /** 等扫码结果：成功给 QQ 号，超时或失败给 null */
  waitForLogin(timeoutMs: number): Promise<string | null>;
  /** 当前磁盘上的二维码（NapCat 每两分钟刷新一次，轮询时取最新的） */
  currentQr(): string | null;
  kill(): Promise<void>;
  alive(): boolean;
}

export interface Provisioner {
  launch(req: LaunchRequest): Promise<ProvisionedInstance>;
}
