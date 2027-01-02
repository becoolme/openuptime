/** Both languages of a string on the changelog page. */
export interface L {
  en: string;
  zh: string;
}

/**
 * `community` entries ship in the open-source edition (the `main` branch) and therefore in Cloud as well.
 * `cloud` entries exist only in the hosted edition (the `cloud` branch) and live in changelog-cloud.ts.
 */
export type Edition = "community" | "cloud";

export interface ChangelogEntry {
  /** anchor, unique across both lists */
  id: string;
  /** YYYY-MM-DD */
  date: string;
  edition: Edition;
  title: L;
  summary: L;
  points: L[];
  /** what the same change means on the hosted service, for a community entry */
  cloud?: L;
  /** what someone running their own copy has to do when upgrading past this change (a probe to update, a variable to set) */
  upgrade?: L;
  link?: { href: string; label: L };
}

/** Community entries, newest first within a day. Cloud-only entries are added by changelog-cloud.ts. */
export const COMMUNITY_ENTRIES: ChangelogEntry[] = [
  {
    id: "mcp-all-workspaces-connect", date: "2027-01-02", edition: "community",
    title: { en: "MCP connects with all workspaces", zh: "授权所有工作区后可连接 MCP" },
    summary: { en: "MCP clients authorized for all workspaces connect again right after you approve them.", zh: "授权“所有工作区”的 MCP 客户端，批准后即可正常连接。" },
    points: [
      { en: "The connection is no longer refused for lacking a workspace header that most clients have no way to send.", zh: "不再因为缺少工作区请求头而拒绝连接，多数客户端本来就无法发送该请求头。" },
      { en: "The agent lists your workspaces first, then names one in each tool call; a call that names none is still refused.", zh: "智能体先列出工作区，再在每次工具调用中指明一个；未指明工作区的调用仍会被拒绝。" },
    ],
    link: { href: "/docs/mcp", label: { en: "Read the MCP docs", zh: "阅读 MCP 文档" } },
  },
  {
    id: "overdue-log-any-database", date: "2027-01-01", edition: "community",
    title: { en: "Overdue monitor log on every database", zh: "逾期监控日志适用于所有数据库" },
    summary: { en: "The scheduler reports overdue monitors in its log even when the database hides its session list.", zh: "即使数据库不允许查看会话列表，调度器也会在日志中报告逾期的监控。" },
    points: [
      { en: "The log line for monitors more than ten minutes overdue no longer depends on the check for stuck database sessions.", zh: "监控逾期超过 10 分钟的日志不再依赖数据库卡住会话的检查。" },
      { en: "On a database that refuses access to its session list, the stuck session check is skipped instead of logging an error every five minutes.", zh: "如果数据库拒绝访问会话列表，会跳过卡住会话的检查，不再每 5 分钟记录一次错误。" },
    ],
  },
  {
    id: "check-history-cleanup", date: "2026-12-28", edition: "community",
    title: { en: "Reliable check history cleanup", zh: "更可靠的检测记录清理" },
    summary: { en: "Checks older than your retention setting are removed on time, also on large installs.", zh: "超过保留期的检测记录会按时清理，数据量大的部署也不例外。" },
    points: [
      { en: "The hourly cleanup removes old checks in small batches, so it no longer times out when there are millions of them.", zh: "每小时的清理改为分小批删除旧检测记录，即使有数百万条也不会再超时。" },
      { en: "Cleanup of old alert logs and server metrics no longer stops when removing checks takes too long.", zh: "检测记录清理过慢时，旧告警日志和服务器指标的清理不再跟着中断。" },
      { en: "A cleanup that fails waits ten minutes before it runs again.", zh: "清理失败后会等待 10 分钟再重试。" },
    ],
  },
  {
    id: "http-metric-readings", date: "2026-12-28", edition: "community",
    title: { en: "Chart numeric response fields", zh: "绘制响应中的数字字段" },
    summary: { en: "HTTP monitors can chart numeric JSON fields per region and warn when a reading crosses a threshold.", zh: "HTTP 监控项可以按区域绘制数字 JSON 字段，并在读数越过阈值时提醒。" },
    points: [
      { en: "Read up to five numeric fields from the response the check already downloads, with no extra request.", zh: "从检测已经下载的响应中读取最多 5 个数字字段，不会额外发起请求。" },
      { en: "History follows the workspace raw-check retention and keeps each region separate.", zh: "历史数据遵循工作区的原始检测保留期，各区域分别显示。" },
      { en: "Optional above or below rules wait for consecutive readings, then recover after readings on the safe side.", zh: "可选的「高于」或「低于」规则会等待连续读数，再在连续回到正常范围后恢复。" },
      { en: "Threshold warnings use the monitor's channels and never change uptime, incidents or status-page subscribers.", zh: "阈值提醒使用监控项自己的渠道，不影响可用率、事件或状态页订阅者。" },
    ],
    upgrade: { en: "Update remote probes before enabling metric readings on a monitor checked from a probe region.", zh: "在探针区域启用指标读数前，请先更新远程探针。" },
    link: { href: "/docs/troubleshoot-200-but-broken#metrics", label: { en: "Read about metric readings", zh: "了解指标读数" } },
  },
  {
    id: "service-monitor-template-catalog", date: "2026-12-28", edition: "community",
    title: { en: "Service monitor template catalog", zh: "服务监控模板目录" },
    summary: { en: "Ten templates cover common services, each with a setup guide in English and Chinese.", zh: "十个模板覆盖常见服务，每个都有中英文接入指南。" },
    points: [
      { en: "New templates check Ollama, OpenAI-compatible APIs, Elasticsearch, GitHub releases, WordPress, Docker registries, the Kubernetes API and MCP servers.", zh: "新增 Ollama、OpenAI 兼容 API、Elasticsearch、GitHub Release、WordPress、Docker Registry、Kubernetes API 和 MCP 服务模板。" },
      { en: "Search the catalog in the docs or in the app, and read what each check proves and which permissions and network access it needs.", zh: "可以在文档或应用中搜索模板，并查看每项检查通过说明什么、需要哪些权限和网络。" },
      { en: "Use template in the docs opens the template in the app; nothing is created until you press Create monitor.", zh: "在文档中点击“使用模板”会在应用中打开该模板；点击“创建监控”之前不会创建任何内容。" },
      { en: "Signing in after your session ends returns you to the page you were on.", zh: "登录状态失效后重新登录，会回到原来的页面。" },
    ],
    link: { href: "/docs/monitor-templates", label: { en: "Browse the template catalog", zh: "浏览模板目录" } },
  },
  {
    id: "http-response-test", date: "2026-12-28", edition: "community",
    title: { en: "Test HTTP responses before saving", zh: "保存前测试 HTTP 响应" },
    summary: { en: "A GET monitor form can run one unsaved request and turn a selected JSON value into an assertion or change alert.", zh: "GET 监控表单可以执行一次未保存的请求，并把选中的 JSON 值生成断言或变化提醒。" },
    points: [
      { en: "Test runs one GET from the first selected region, without creating a monitor, recording check history, opening an incident or sending an alert.", zh: "测试会从第一个所选区域执行一次 GET，不会创建监控项、记录检测历史、创建事件或发送告警。" },
      { en: "The result shows status and latency beside a bounded redacted response body; invalid, empty and truncated bodies are labelled instead of being treated as complete JSON, and secret-shaped assertion failures hide their values.", zh: "结果会显示状态码、延迟，以及有长度限制且已脱敏的响应体；无效、为空或被截断的响应体会明确标注，不会当作完整 JSON；疑似密钥字段的断言失败也会隐藏其值。" },
      { en: "Select a nested JSON field or array item to add an editable assertion or notify-on-change path; false, 0 and null keep their JSON types.", zh: "选择嵌套 JSON 字段或数组项，即可添加可编辑的断言或变化通知路径；false、0 和 null 会保留各自的 JSON 类型。" },
      { en: "The POST /api/monitors/http/preview endpoint uses the same target, region, permission and manual-check rate-limit rules; a preview that keeps stored masked headers is limited to owners and admins.", zh: "POST /api/monitors/http/preview 接口遵守相同的目标、区域、权限和手动检测频率限制；保留已保存脱敏请求头的预览仅限所有者和管理员。" },
    ],
    cloud: { en: "On the hosted service, a preview the region attempts uses one check credit; an unavailable region uses none.", zh: "在托管服务上，区域实际尝试执行的预览消耗 1 次检查额度；区域不可用时不消耗。" },
    upgrade: { en: "Update remote probes before using response previews or null-typed assertions with them; older probes keep running ordinary checks and report that an upgrade is required for these previews.", zh: "在远程探针上使用响应预览或 null 类型断言前，请先更新探针；旧版探针仍可执行普通检测，但会提示这些预览需要升级。" },
    link: { href: "/docs/troubleshoot-200-but-broken", label: { en: "Read the JSON assertion guide", zh: "阅读 JSON 断言指南" } },
  },
  {
    id: "recovery-message-duration", date: "2026-12-28", edition: "community",
    title: { en: "Outage duration in recovery messages", zh: "恢复消息附带故障时长" },
    summary: { en: "Chat messages about a recovered monitor now say how long the outage lasted.", zh: "监控恢复时，聊天消息会写明故障持续了多久。" },
    points: [
      { en: "The built-in recovery message ends with the duration, such as “down for 5 min”, in Lark, Slack, Discord, Telegram, Teams and the other channels that use the same text.", zh: "内置的恢复消息末尾会附上时长，例如 “down for 5 min”，适用于飞书、Slack、Discord、Telegram、Teams 以及使用同一文案的其他渠道。" },
      { en: "A monitor that was slow rather than down says “slow for” instead.", zh: "如果监控只是响应变慢而没有宕机，则显示为 “slow for”。" },
    ],
  },
  {
    id: "clearer-setup-screens", date: "2026-12-28", edition: "community",
    title: { en: "Clearer setup screens", zh: "更清楚的设置界面" },
    summary: { en: "Monitor templates, inventories, private probes, alert sources, usage rules and incident investigations are easier to read and use, on phones too.", zh: "监控模板、JSON 清单、私有探针、告警来源、用量规则和事件调查更易读、更好操作，手机上也一样。" },
    points: [
      { en: "Enrolling a private probe gives you the full command to start it, and its capabilities are listed by name.", zh: "登记私有探针后会给出完整的启动命令，探针能力也以名称列出。" },
      { en: "Import, inventory sync and export share one menu on the Monitors page, and applying an inventory asks before it deletes monitors.", zh: "监控页的导入、清单同步和导出合并到一个菜单，应用清单前会先确认是否删除监控项。" },
      { en: "A new alert source shows where to paste its webhook URL, and channels are listed by their proper names.", zh: "新建告警来源后会说明 Webhook 地址填在哪里，渠道类型显示正式名称。" },
      { en: "Usage rules explain when they warn and recover, and say why a rule cannot be added or saved.", zh: "用量规则会说明何时告警、何时恢复，以及规则无法添加或保存的原因。" },
      { en: "Incident investigations no longer repeat titles or the UTC label, and list the sources searched in a collapsed section.", zh: "事件调查不再重复标题和 UTC 标记，查找过的来源收进可展开的区域。" },
    ],
  },
  {
    id: "d1-storage-provider", date: "2026-12-27", edition: "community",
    title: { en: "Cloudflare D1 storage", zh: "Cloudflare D1 存储" },
    summary: { en: "Self-hosted Workers can choose D1 or PostgreSQL when deploying OpenUptime.", zh: "自托管 Worker 部署时可选择 D1 或 PostgreSQL 作为数据库。" },
    points: [
      { en: "PostgreSQL remains the default, while D1 has a separate binding, configuration and migrations.", zh: "默认仍使用 PostgreSQL，D1 使用独立的绑定、配置和迁移。" },
      { en: "Indexed recent-sample queries, daily totals and merged continuous observations reduce reads from check history.", zh: "最近采样走索引、状态页读取日汇总，连续观测合并存储，减少历史数据读取。" },
      { en: "MCP results, incident changes and durable alert tasks commit together on D1.", zh: "D1 上的 MCP 结果、事件变化和持久化告警任务一起提交。" },
    ],
    cloud: { en: "The hosted service continues to use PostgreSQL.", zh: "托管服务继续使用 PostgreSQL。" },
    link: { href: "/docs/d1", label: { en: "Deploy with D1", zh: "使用 D1 部署" } },
  },
  {
    id: "inbound-alert-sources", date: "2026-12-27", edition: "community",
    title: { en: "Inbound alert sources", zh: "接收外部告警" },
    summary: { en: "Receive Alertmanager, Grafana and generic JSON alerts in a project and route them through chosen channels.", zh: "在项目中接收 Alertmanager、Grafana 和通用 JSON 告警，并通过选定的渠道发送。" },
    points: [
      { en: "Create a project-scoped source with a token that can be rotated or revoked and only works for its configured format and project.", zh: "创建项目级来源，令牌可以轮换或撤销，并且只对配置的格式和项目有效。" },
      { en: "Replaying an event makes no duplicate incident, an older event cannot reopen a resolved alert, and a new occurrence after recovery opens a new internal incident.", zh: "重放同一事件不会重复创建事件，较旧的事件不能重新打开已恢复的告警，恢复后的新一轮触发会创建新的内部事件。" },
      { en: "External alerts stay internal: they never change monitor uptime or public status pages, and their payload cannot choose channels.", zh: "外部告警保持内部可见：不会改变监控可用率或公开状态页，载荷也不能选择渠道。" },
      { en: "Retries respect the current channel selection and maintenance windows, and operators can inspect delivery results without seeing credentials.", zh: "重试发送前会重新检查当前渠道和维护窗口，运维人员无需查看凭据即可查看发送结果。" },
      { en: "An alert first seen during maintenance is sent when its sender repeats it after the window, and revoking or deleting a source closes its open incidents without a recovery alert.", zh: "维护期间首次出现的告警会在窗口结束后发送方再次提交时发送；撤销或删除来源会关闭其未恢复的事件，不发送恢复通知。" },
    ],
    link: { href: "/docs/inbound-alerts", label: { en: "Read the inbound alert guide", zh: "阅读外部告警接入指南" } },
  },
  {
    id: "alert-grouping", date: "2026-12-27", edition: "community",
    title: { en: "Group related chat alerts", zh: "相关聊天告警分组汇总" },
    summary: { en: "Project alert settings can group alerts by project or by a chosen monitor tag, send the first failure immediately, and summarize later failures and recoveries in chat channels.", zh: "项目告警设置可以按项目或选定的监控标签对告警分组，第一条故障立即发送，后续故障与恢复在聊天渠道中汇总。" },
    points: [
      { en: "Grouped chat destinations get the first failure right away, then one summary with the failing count and incident links at the update interval; a new failure appears at the next update even while unchanged groups wait for a longer repeat interval.", zh: "开启分组后，聊天渠道会立即收到第一条故障，之后按更新间隔收到一条含故障数量和事件链接的汇总；即使没有变化的组在等待更长的重复间隔，新故障也会在下一次更新中出现。" },
      { en: "Recoveries are summarized with the members still failing, and full recovery is announced once after the final active incident resolves.", zh: "恢复情况会与仍在故障的成员一起汇总，直到最后一个活动事件恢复后才发送一次完全恢复通知。" },
      { en: "Maintenance, dependencies, flapping suppression and alert routing decide membership before grouping, groups are computed per destination and never cross projects, and delivery log summaries list the incidents they covered.", zh: "维护窗口、依赖关系、抖动抑制和告警路由会先于分组生效，分组按目标渠道分别计算且不会跨项目合并，投递日志中的汇总会列出所包含的事件。" },
      { en: "Turning off grouping cancels pending summaries. Changing a monitor’s tags or channels updates who receives the next summary, and a summary that is retried leaves out incidents that have changed since.", zh: "关闭分组后将取消待发送的摘要。修改监控标签或渠道后，下次汇总会按新设置发送；重试发送的汇总会去掉状态已变化的事件。" },
      { en: "Other channel types, email and push still deliver each incident separately, as do alerts from MCP monitors and server usage rules; incident ownership, acknowledgement, reminders, escalation and uptime stay per monitor.", zh: "其他类型的渠道、邮件和推送仍逐个事件发送，MCP 监控和服务器用量规则的告警也不参与分组；事件归属、确认、提醒、升级和可用率仍按监控项计算。" },
    ],
    link: { href: "/docs/api#channels", label: { en: "Read about alert grouping in the API docs", zh: "在 API 文档中了解告警分组" } },
  },
  {
    id: "json-monitor-inventories", date: "2026-12-27", edition: "community",
    title: { en: "Sync monitors from JSON inventories", zh: "从 JSON 清单同步监控项" },
    summary: { en: "Preview changes to HTTP monitors from a JSON inventory over HTTPS.", zh: "通过 HTTPS 读取 JSON 清单，预览并应用 HTTP 监控项变更。" },
    points: [
      { en: "The preview lists additions, edits, missing targets, conflicts and skipped rows and expires when the connection or proposed changes differ.", zh: "预览列出新增、修改、缺失目标、冲突和跳过的行，连接或待应用的变更有调整时需重新预览。" },
      { en: "Stable service IDs preserve monitor history across renames, local fields and manually created monitors stay untouched, removals are explicit and applying the same inventory twice changes nothing.", zh: "稳定的服务 ID 在重命名后仍保留监控历史，本地字段和手动创建的监控项不受影响，移除需要明确确认，重复应用同一清单不会产生变化。" },
      { en: "Opt-in periodic refresh applies valid additions and managed fields only; a timeout, empty list or invalid document shows a readable reason, keeps the last successful sync and never pauses or deletes a monitor.", zh: "可选的定期刷新只应用有效的新增条目和清单管理的字段；超时、空列表或无效文档会显示可读原因、保留上次成功同步时间，且绝不会暂停或删除监控项。" },
      { en: "A workspace can have up to 20 connections, and each one's name, URL and headers can be edited later.", zh: "每个工作区最多 20 个连接，名称、地址和请求头均可在创建后修改。" },
      { en: "Incomplete downloads and unsafe redirects are rejected, and changing origins requires clearing or replacing stored credentials.", zh: "系统会拒绝不完整的下载和不安全的重定向，跨源更换地址需清除或替换已保存的凭据。" },
    ],
    cloud: { en: "On the hosted service, plan limits for active monitors and check intervals are checked again when an inventory is applied and on periodic refresh.", zh: "在托管服务上，应用清单和定期刷新时会再次检查套餐的活跃监控项和检测间隔限制。" },
    link: { href: "/docs/inventories", label: { en: "Read the inventory docs", zh: "阅读清单同步文档" } },
  },
  {
    id: "outbound-private-probes", date: "2026-12-27", edition: "community",
    title: { en: "Monitor private networks with outbound probes", zh: "用出站探针监控私有网络" },
    summary: { en: "Enroll a probe that connects out to OpenUptime and checks internal HTTP and TCP services without an inbound port.", zh: "登记一个主动连接 OpenUptime 的探针，无需开放入站端口即可检测内网的 HTTP 和 TCP 服务。" },
    points: [
      { en: "A project administrator enrolls a probe, chooses its private region, can rotate its token and can revoke it.", zh: "项目管理员可以登记探针、选择私有区域、轮换令牌，也可以撤销探针。" },
      { en: "The probe polls for time-limited jobs over an outbound HTTPS connection and submits results against a lease, so a disconnected probe leaves a check inconclusive instead of retrying the private target elsewhere.", zh: "探针通过出站 HTTPS 连接领取限时任务并按租约提交结果；探针断开时检测结果为无法确定，不会在其他位置重试私有目标。" },
      { en: "Private HTTP GET and TCP checks keep their project and network restrictions during spot checks and imports.", zh: "私有 HTTP GET 和 TCP 检测在手动检测和导入时也会遵守项目及网络范围限制。" },
      { en: "The Probes page lists each enrolled probe with its connection state, capabilities and recent activity.", zh: "探针页面会列出每个已登记的探针及其连接状态、能力和最近活动。" },
      { en: "A busy probe runs up to 16 checks at once; further checks wait briefly for a slot without losing any of their own timeout.", zh: "繁忙的探针最多同时运行 16 个检测；其余检测会短暂等待空闲名额，且不占用自身的超时时间。" },
    ],
    upgrade: { en: "Existing URL-based probes and server agents keep working unchanged. Update a probe before running it in outbound mode with PROBE_TOKEN and OPENUPTIME_URL.", zh: "现有基于 URL 的探针和服务器 agent 无需任何改动即可继续工作。要以出站模式运行探针，请先更新探针并设置 PROBE_TOKEN 和 OPENUPTIME_URL。" },
    link: { href: "/docs/regions", label: { en: "Read the multi-region docs", zh: "阅读多区域检测文档" } },
  },
  {
    id: "probe-health-view", date: "2026-12-27", edition: "community",
    title: { en: "Probe health by region", zh: "按区域查看探针健康状况" },
    summary: { en: "A new Probes page and scoped read API show each remote probe's readiness, capabilities, recent workload and why a selected check cannot run there.", zh: "新增“探针”页面和按范围读取的接口，显示每个远程探针的就绪状态、能力、近期负载，以及已选检测无法在该区域运行的原因。" },
    points: [
      { en: "See the region, readiness, version when known, capabilities, last successful and attempted contact, and whether the observation is stale for each probe.", zh: "每个探针都会显示区域、就绪状态、已知版本、能力、最近成功及尝试联系的时间，以及观测是否已过期。" },
      { en: "A failed target check still counts as successful probe contact, and the page explains when an older probe omits a required capability.", zh: "目标检测失败仍算成功联系到探针，旧探针未声明检测所需的能力时会显示原因。" },
      { en: "Recent workload and blockers are scoped to the active project or the all-projects view; endpoint URLs, credentials and target payloads are never returned.", zh: "近期负载和受阻检测只统计当前项目或全部项目视图中的内容；不会返回端点地址、凭据或目标负载。" },
      { en: "A region with several probes lists each one and shows as degraded when some fail while another still works; contact history survives restarts.", zh: "有多个探针的区域会逐一列出，部分探针故障而仍有探针可用时显示为降级；联系记录在重启后仍会保留。" },
      { en: "Opening the view reads readiness and capability answers only; it never runs a target check, changes a verdict or sends an alert.", zh: "打开该页面只读取就绪状态和能力应答，不会执行目标检测、改变监控结论或发送告警。" },
    ],
    upgrade: { en: "Update remote probes to report their version and readiness; older probes keep working and show their version as unknown.", zh: "请更新远程探针以报告版本和就绪状态；旧版探针仍可继续使用，版本会显示为未知。" },
    link: { href: "/docs/regions", label: { en: "Read the multi-region docs", zh: "阅读多区域检测文档" } },
  },
  {
    id: "probe-pools", date: "2026-12-27", edition: "community",
    title: { en: "Several probes per region", zh: "同一区域支持多个探针" },
    summary: { en: "A region can now run checks across several probes, with safe replacement and one regional result per run.", zh: "一个区域现在可以在多个探针之间分配检测，支持安全改派，每轮仍只产生一个区域结果。" },
    points: [
      { en: "List several probe URLs under one region in PROBE_REGIONS; successive checks spread across ready instances and concurrent work avoids busy ones, while each run still counts once for the region.", zh: "在 PROBE_REGIONS 的同一区域下列出多个探针 URL，连续检测会分摊到就绪实例，并发检测会避开忙碌实例，而每轮仍只按该区域计一次。" },
      { en: "A probe that cannot be reached before dispatch or refuses the request, including one with the wrong secret, is replaced within the same region and network scope; checks needing newer features only use probes that advertise them.", zh: "在发出检测前无法连接，或拒绝请求（包括密钥不一致）的探针，会由同一区域、同一网络范围内的探针接替；需要新功能的检测只会发给声明支持它的探针。" },
      { en: "A real target failure is final and is never retried on another probe to look for a passing result; a mutating HTTP or MCP call with an uncertain result after a timeout or gateway error is not replayed, and late answers are ignored.", zh: "真实的目标失败就是最终结果，不会为了找到成功结果而改到其他探针重试；超时或网关异常导致结果不确定时，不会重复发送可能产生副作用的 HTTP 请求或 MCP 调用，迟到的回应会被忽略。" },
      { en: "Private regions only use their own private probes; when a monitor selects a private region and no selected region answers, the result is inconclusive and names the reason instead of running from the coordinator.", zh: "私有区域只会使用自己的私有探针；监控选择了私有区域而所选区域都没有应答时，结果为无法确定并说明原因，不会改由协调器执行。" },
    ],
    link: { href: "/docs/regions", label: { en: "Read the multi-region docs", zh: "阅读多区域检测文档" } },
  },
  {
    id: "server-usage-alerts", date: "2026-12-27", edition: "community",
    title: { en: "CPU, memory and disk usage alerts", zh: "CPU、内存和磁盘用量告警" },
    summary: { en: "Servers can warn when CPU, memory or a disk mount stays above a limit for several reports in a row.", zh: "服务器可以在 CPU、内存或某个磁盘挂载点连续多次超过上限时发出告警。" },
    points: [
      { en: "Add rules per server for CPU, memory and each disk mount with a threshold, consecutive reports, recovery reports and alert channels.", zh: "可为每台服务器的 CPU、内存和每个磁盘挂载点分别添加规则，设置阈值、连续上报次数、恢复所需上报次数和告警渠道。" },
      { en: "A sustained breach sends one warning and one recovery. Missing mounts and unknown totals keep active warnings open.", zh: "持续超限只告警一次，恢复时通知一次。挂载点缺失或总量未知时保留已有告警。" },
      { en: "While a sample is retained, a repeated report ID cannot overwrite newer readings. Muted reports break the streak.", zh: "采样记录保留期间，重复的上报 ID 不会覆盖新读数。静音期间的上报会中断连续计数。" },
      { en: "Rules honor maintenance windows, server mutes, channel permissions and webhook settings, and the server page shows the current reading and active warnings next to the matching charts.", zh: "规则遵守维护窗口、服务器静音、渠道权限和 Webhook 设置，服务器详情页会在对应图表旁显示当前读数和进行中的告警。" },
      { en: "Existing agents keep working without an update; a server that stops reporting stays with the offline monitor.", zh: "现有 Agent 无需更新即可继续使用；服务器停止上报时仍由离线监控处理。" },
    ],
    link: { href: "/docs/servers", label: { en: "Read the server monitoring docs", zh: "阅读服务器监控文档" } },
  },
  {
    id: "incident-investigation-evidence", date: "2026-12-27", edition: "community",
    title: { en: "Correlated incident evidence", zh: "关联事件证据" },
    summary: { en: "The incident page and a new read-only MCP tool bring the evidence around the first failure together in one timestamp-ordered view.", zh: "事件页面和新的只读 MCP 工具把首次故障前后的证据汇总到同一时间线中。" },
    points: [
      { en: "A fixed window from 15 minutes before to 60 minutes after the first failure shows regional check results and diagnosis, field changes, MCP contract changes, related incidents and linked server readings with links; the sequence alone does not set a root cause.", zh: "固定时间窗口覆盖首次故障前 15 分钟到之后 60 分钟，按时间顺序展示各区域检测结果与诊断、字段变化、MCP 契约变化、相关事件和关联服务器读数并附链接；事件顺序本身不代表根因。" },
      { en: "Opening the incident later uses the original window and marks evidence that is missing, expired or truncated instead of treating it as healthy; when there is too much to show, what happened closest to the first failure is kept.", zh: "稍后再打开事件仍使用原时间窗口，并对缺失、已过期或被截断的证据明确标注，而不是当作一切正常；内容过多时保留最接近首次故障的部分。" },
      { en: "Each monitor keeps up to 500 field changes for 30 days, with sensitive fields redacted even inside nested objects, regardless of alert delivery.", zh: "无论是否发送通知，每个监控项最多保留最近 30 天的 500 条字段变化记录，嵌套对象中的敏感字段也会脱敏。" },
      { en: "The investigate_incident MCP tool returns the same bounded evidence model to agents as the team incident view, without running checks, acknowledging the incident or sending alerts; MCP contract changes are shown to workspace owners and admins only.", zh: "investigate_incident MCP 工具向 Agent 返回与团队事件页面相同的有上限证据模型，不会执行检测、确认事件或发送告警；MCP 契约变化仅对工作区所有者和管理员可见。" },
    ],
    link: { href: "/docs/mcp", label: { en: "Read the MCP docs", zh: "阅读 MCP 文档" } },
  },
  {
    id: "custom-chat-alert-messages", date: "2026-12-27", edition: "community",
    title: { en: "Custom Slack and Feishu alert messages", zh: "自定义 Slack 和飞书告警消息" },
    summary: { en: "Slack and Lark / Feishu channels can use their own opening and recovery wording, with a sample preview before saving.", zh: "Slack 和 Lark / 飞书渠道可以使用自定义的故障与恢复消息，并在保存前查看示例预览。" },
    points: [
      { en: "Managers can set separate opening and recovery templates with placeholders for project, monitor, state, time, duration and the incident link; unknown placeholders are refused before saving.", zh: "管理员可为故障和恢复消息分别设置模板，支持项目、监控项、状态、时间、时长和事件链接占位符；未知占位符会在保存前被拒绝。" },
      { en: "Previews, deliveries and retries use the workspace language for status and duration.", zh: "预览、发送和重试都按工作区语言显示状态和时长。" },
      { en: "The preview sends nothing, and a separate test action sends the built-in test message.", zh: "预览不会发送通知，点击测试才会发送内置测试消息。" },
      { en: "Long text is shortened to fit the channel while the incident link stays whole, and substituted names cannot trigger mentions; reminders, escalations and other alerts keep their built-in wording.", zh: "过长文本会按渠道限制截断并保留完整事件链接，替换进来的名称不会触发提及；提醒、升级和其他告警继续使用内置文案。" },
      { en: "Without a template, channels keep the default wording, now with names from your monitors shown as plain text and very long messages shortened.", zh: "未设置模板的渠道仍使用默认文案，但监控名称等内容会按纯文本显示，过长的消息会被截断。" },
    ],
  },
  {
    id: "workspace-retry-scope", date: "2026-12-27", edition: "community",
    title: { en: "Consistent workspace retries", zh: "工作区创建重试" },
    summary: { en: "Retrying a workspace creation with the same idempotency key no longer creates a duplicate when no workspace is selected.", zh: "未选择工作区时，使用同一幂等键重试创建请求不会再重复创建工作区。" },
    points: [
      { en: "When no workspace is selected, requests consistently use the workspace you joined first.", zh: "未选择工作区时，请求默认使用你最早加入的工作区。" },
    ],
  },
  {
    id: "monitor-templates", date: "2026-12-27", edition: "community",
    title: { en: "Monitor templates", zh: "监控模板" },
    summary: { en: "Start common health checks from reusable templates, then review and edit the finished monitor before creating it.", zh: "从可复用模板开始常见健康检查，创建前可审阅并修改完整监控配置。" },
    points: [
      { en: "The dashboard has a Templates picker with OpenUptime readiness and Spring Boot Actuator health examples.", zh: "控制台新增模板选择器，内置 OpenUptime 就绪检查和 Spring Boot Actuator 健康检查示例。" },
      { en: "REST and MCP expose the same read-only catalog and draft preparation; saving still uses the normal monitor creation permissions, limits and target validation.", zh: "REST 和 MCP 使用同一套只读目录与草稿准备接口；保存仍沿用正常的监控创建权限、套餐限制和目标校验。" },
      { en: "Share links omit secret inputs and require URLs without credentials, queries or fragments.", zh: "分享链接不包含密钥输入，网址也不能包含凭据、查询参数或片段。" },
    ],
    link: { href: "/docs/monitor-templates", label: { en: "Read the monitor template guide", zh: "阅读监控模板指南" } },
  },
  {
    id: "compose-postgresql-19", date: "2026-12-27", edition: "community",
    title: { en: "PostgreSQL 19 in Compose", zh: "Compose 使用 PostgreSQL 19" },
    summary: { en: "New Docker Compose deployments start with PostgreSQL 19.", zh: "新部署的 Docker Compose 默认使用 PostgreSQL 19。" },
    points: [
      { en: "The database stays in a named volume across container restarts.", zh: "重启容器后，数据库仍保存在命名数据卷中。" },
    ],
    upgrade: { en: "Before switching from 18, stop the app, back up the database and restore into a fresh volume on 19. Keep the old volume for rollback.", zh: "从 18 升级前先停止应用并备份数据库，再将备份恢复到 19 的新数据卷。保留旧卷以便回退。" },
    link: { href: "/docs/backup", label: { en: "Upgrade PostgreSQL", zh: "升级 PostgreSQL" } },
  },
  {
    id: "server-report-retry", date: "2026-12-19", edition: "community",
    title: { en: "Server reports are retried", zh: "服务器上报失败后自动重试" },
    summary: { en: "The server agent sends a failed report again within seconds instead of waiting for the next one.", zh: "服务器 agent 上报失败后会在几秒内重试，不再等到下一次上报。" },
    points: [
      { en: "A report that gets no answer or a server error is tried up to two more times; one that is refused, such as for a wrong key, is not.", zh: "没有得到响应或遇到服务端错误的上报最多再试两次；被拒绝的上报（例如密钥错误）不会重试。" },
      { en: "A report is stored in full or not at all, and a retry of a stored report is not counted twice.", zh: "一次上报要么完整存储，要么完全不存储；已存储的上报重试时不会重复计算。" },
    ],
    upgrade: { en: "Upgrade OpenUptime first, then run the install command again on each server to get agent 0.1.9. Older agents keep working without retries.", zh: "请先升级 OpenUptime，再在每台服务器上重新运行安装命令以更新到 agent 0.1.9。旧版 agent 可以继续使用，但不会重试。" },
  },
  {
    id: "fewer-missed-server-reports", date: "2026-12-19", edition: "community",
    title: { en: "Fewer false server offline alerts", zh: "减少服务器离线误报" },
    summary: { en: "Server reports and heartbeats no longer wait for a free database connection when the API runs on Cloudflare Workers.", zh: "API 运行在 Cloudflare Workers 上时，服务器上报和心跳不再因等待空闲数据库连接而丢失。" },
    points: [
      { en: "Database connections are released as soon as a query ends, so a healthy server is less likely to be shown as offline.", zh: "查询结束后会立即释放数据库连接，正常运行的服务器更不容易被误判为离线。" },
      { en: "Error logs no longer contain query values such as agent keys, and now include the underlying database error.", zh: "错误日志不再包含 Agent 密钥等查询参数，并会记录底层的数据库错误。" },
    ],
    upgrade: { en: "If you deploy to Cloudflare Workers with Hyperdrive, turn off query caching on its configuration before upgrading: queries become cacheable with this change, and cached results would be out of date.", zh: "如果你使用 Hyperdrive 部署到 Cloudflare Workers，请在升级前关闭该配置的查询缓存：此次改动后查询会变为可缓存，缓存结果可能过期。" },
  },
  {
    id: "accessible-app-controls", date: "2026-12-16", edition: "community",
    title: { en: "More accessible app controls", zh: "应用控件更易访问" },
    summary: { en: "Dialogs, switches, pickers and status-page uptime bars now work better with keyboards and screen readers.", zh: "对话框、开关、选择器和状态页可用率条现在更适合键盘和屏幕阅读器使用。" },
    points: [
      { en: "Destructive actions open a focused confirmation dialog instead of the browser's blocking prompt.", zh: "破坏性操作现在通过可聚焦的确认对话框进行，不再使用浏览器阻塞式提示。" },
      { en: "Dropdowns and the project switcher support arrow keys, Home and End, typing to jump to an option, and visible focus.", zh: "下拉框和项目切换器支持方向键、Home 和 End、输入字符跳转选项，并显示清晰的焦点。" },
      { en: "Small text has stronger contrast, common controls have larger touch targets, and each page starts with a skip link.", zh: "小号文字对比度更高，常用控件的触控目标更大，每个页面开头都有跳转链接。" },
      { en: "A status-page uptime bar is announced as one summary, with a button for choosing a day and reading its incidents.", zh: "状态页上的可用率条会以一条汇总朗读，并提供按钮选择日期、查看当天事件。" },
    ],
  },
  {
    id: "chinese-docs-labels-complete", date: "2026-12-16", edition: "community",
    title: { en: "Chinese docs and labels completed", zh: "补齐中文文档与标签" },
    summary: { en: "Texts that stayed in English in the Chinese interface are translated now, and the Chinese API reference no longer loses whole sections.", zh: "中文界面里原来显示英文的文字现在都有译文，中文 API 参考也不再缺少整段内容。" },
    points: [
      { en: "The Resolve button, the Investigating status and example names such as the CI deploy hook placeholder now show in Chinese; icon-only buttons such as the theme toggle and the component move buttons are read out in the interface language too.", zh: "“解决”按钮、“排查中”状态和 CI 部署回调等示例名称现在都显示中文，主题切换和组件上移/下移等图标按钮的读屏标签也跟随界面语言。" },
      { en: "The Chinese API reference now includes the import preview, MCP server monitors and domain registration expiry sections, and the English page no longer shows Chinese paragraphs mixed into it.", zh: "中文 API 参考补上了导入预览、MCP 服务监控和域名注册到期三个章节，英文页面也不再混入中文段落。" },
      { en: "Docs, changelog and comparison pages now carry a canonical address and a share image for each language, so search results and link previews point at the right version instead of a duplicate.", zh: "文档、更新日志和对比页面现在为每个语言带上 canonical 地址和分享图，搜索结果与链接预览会指向正确的版本，不再出现重复内容。" },
      { en: "The 404 page no longer links to a page that does not exist.", zh: "404 页面不再链接到不存在的页面。" },
    ],
    link: { href: "/docs/api", label: { en: "Read the API docs", zh: "阅读 API 文档" } },
  },
  {
    id: "web-platform-hardening", date: "2026-12-16", edition: "community",
    title: { en: "Server-rendered sign-in and a report-only CSP", zh: "服务端渲染登录页与仅报告 CSP" },
    summary: { en: "Sign-in pages render on the server in your language, and pages carry a report-only content security policy.", zh: "登录类页面改由服务器按你的语言直接渲染，全站页面带上了仅报告模式的内容安全策略。" },
    points: [
      { en: "Sign in, password reset, invitations and OAuth consent open with real server-rendered content instead of a blank page, and their titles come in the page's language; sign-up shows its heading while its options load.", zh: "登录、找回密码、邀请和 OAuth 授权页面现在直接渲染出真实内容，不再先白屏等待脚本，页面标题也会随语言显示；注册页在加载选项时先显示标题。" },
      { en: "The theme switch no longer reloads the page, so a half-filled form keeps what you typed.", zh: "切换深浅色不再刷新页面，填了一半的表单内容不会丢失。" },
      { en: "Pages carry a report-only content security policy that allows fonts from this site only, and reports go to /api/csp-report, preparing an enforcing policy without breaking anything.", zh: "全站页面带上了仅报告模式的内容安全策略，字体只允许来自本站，报告发送到 /api/csp-report，为将来正式启用做准备，期间不影响任何功能。" },
      { en: "The status embed badge only ever links to http(s) addresses.", zh: "状态嵌入徽章只会链接到 http(s) 地址。" },
    ],
  },
  {
    id: "self-hosted-fonts", date: "2026-12-16", edition: "community",
    title: { en: "Self-hosted web fonts", zh: "自托管网页字体" },
    summary: { en: "Every page now serves its fonts from the app's own origin instead of Google Fonts.", zh: "所有页面的字体现在都由应用自己的域名提供，不再从 Google Fonts 加载。" },
    points: [
      { en: "Pages make no requests to Google Fonts, so visitors' IP addresses are no longer sent there.", zh: "页面不再向 Google Fonts 发出请求，访客的 IP 地址不会再被发送出去。" },
      { en: "Self-hosted installs show the same fonts offline and where Google Fonts is slow or blocked.", zh: "自托管的安装在离线或 Google Fonts 缓慢、无法访问的环境中也能显示相同的字体。" },
      { en: "Chinese, Japanese and Korean pages load only the font slices their own script needs.", zh: "中文、日文和韩文页面只加载各自文字所需的字体切片。" },
    ],
  },
  {
    id: "auth-loading-error-states", date: "2026-12-16", edition: "community",
    title: { en: "Clearer sign-in and loading errors", zh: "更清楚的登录与加载错误" },
    summary: { en: "Sign-in verification, detail pages and recurring maintenance now fail visibly instead of blocking or loading forever.", zh: "登录验证、详情页和周期维护现在会明确显示失败原因，不再一直卡住或无限加载。" },
    points: [
      { en: "Existing accounts with shorter passwords can sign in again; the eight-character minimum still applies to new passwords.", zh: "使用较短密码的现有账号可以正常登录；新密码仍至少需要 8 个字符。" },
      { en: "The sign-in form waits for its options, shows a retry when verification cannot load, and only submits after verification succeeds where it is required.", zh: "登录表单会先等待登录选项加载；验证加载失败时可重试，需要人机验证时必须验证成功后才能提交。" },
      { en: "Monitor, incident and status page details say when they are missing or cannot load, with a way back and a retry instead of an endless skeleton.", zh: "监控、事件和状态页详情会明确提示不存在或加载失败，并提供返回和重试，不再一直显示骨架屏。" },
      { en: "Form errors are announced to assistive technology, and recurring maintenance checks the time zone before it is sent.", zh: "表单错误现在会被辅助技术朗读，周期维护窗口也会在提交前检查时区。" },
      { en: "Known server, sign-in and workspace invitation errors use the Chinese interface language instead of falling back to English.", zh: "已知的服务器、登录和工作区邀请错误在中文界面中显示中文，不再直接显示英文。" },
    ],
  },
  {
    id: "http-field-change-alerts", date: "2026-12-16", edition: "community",
    title: { en: "HTTP field change alerts", zh: "HTTP 字段变化提醒" },
    summary: { en: "Get notified when selected JSON response fields or the whole response content changes.", zh: "JSON 响应中指定字段的值或整个响应内容变化时，发送提醒。" },
    points: [
      { en: "Watch up to 10 JSON paths on an HTTP monitor; the first valid response establishes the baseline without notifying.", zh: "每个 HTTP 监控可监听最多 10 个 JSON 路径，首次有效响应只建立基准，不发送通知。" },
      { en: "Changes show previous and current values through the monitor's alert channels, with delivery retries and no outage incident.", zh: "变化通过监控的通知渠道发送，包含变化前后的值，发送失败会重试，不创建故障事件。" },
      { en: "Use $ for the whole JSON response, plain text or HTML; text changes include whitespace, while JSON ignores object key order.", zh: "使用 $ 监听整个 JSON 响应、纯文本或 HTML；文本比较包含空白差异，JSON 比较忽略对象键顺序。" },
      { en: "Invalid JSON preserves subfield baselines; multi-region checks update values only when every selected region succeeds and agrees.", zh: "无效 JSON 保留子字段的上次基准；多区域检测仅在所选区域均成功且结果一致时更新基准。" },
      { en: "Webhooks receive changes only when they select the monitor.changed event, PagerDuty gets them as change events that do not page, and pausing or rescheduling a monitor keeps its baseline.", zh: "Webhook 需明确选择 monitor.changed 事件才会收到变化；PagerDuty 以不触发呼叫的变更事件接收；暂停或调整检测频率不会重置基准。" },
    ],
    upgrade: { en: "Update remote probes before enabling field change alerts on monitors that use them.", zh: "使用远程探针的监控启用字段变化提醒前，需要先更新探针。" },
    link: { href: "/docs/troubleshoot-200-but-broken#field-changes", label: { en: "Read the response monitoring guide", zh: "阅读响应监控指南" } },
  },
  {
    id: "api-security-hardening", date: "2026-12-15", edition: "community",
    title: { en: "Tighter API safeguards", zh: "更严格的 API 防护" },
    summary: { en: "Request size limits, per-credential rate limits and immediate session revocation now protect the API.", zh: "API 现在具备请求大小限制、按凭证限流和即时会话失效保护。" },
    points: [
      { en: "Ordinary API bodies over 256 KB are refused before parsing; monitor imports keep their separate 4 MB limit.", zh: "普通 API 请求正文超过 256 KB 会在解析前被拒绝；监控导入仍使用单独的 4 MB 上限。" },
      { en: "Each session, API key or authorized agent is limited to 120 writes in five minutes, and an API key or agent to 300 reads (a signed-in browser session to 1,200), including list and report endpoints.", zh: "每个登录会话、API 密钥或已授权代理在五分钟内最多写入 120 次；API 密钥和代理最多读取 300 次，浏览器登录会话最多 1200 次，列表和报表端点也包含在内。" },
      { en: "Password resets and other session revocation take effect immediately instead of after a short cache window.", zh: "重置密码及其他会话失效操作会立即生效，不再经过短暂的缓存窗口。" },
      { en: "When email is not configured, logs contain only a masked recipient and the subject, never reset links or message bodies, unless EMAIL_LOG_BODY=true is set for local testing.", zh: "未配置邮件发送时，日志只包含脱敏收件人和主题，不会包含重置链接或邮件正文；本地测试可设置 EMAIL_LOG_BODY=true 恢复完整记录。" },
      { en: "The operator reference now documents the database and its backups as the trust boundary for stored integration credentials.", zh: "运维参考文档现在明确说明，数据库及其备份是已保存集成凭证的信任边界。" },
    ],
    upgrade: { en: "Without a mail transport, emails are no longer written to the log. If you take invitation or reset links from the log on a local install, set EMAIL_LOG_BODY=true.", zh: "未配置邮件发送时，邮件不再写入日志。如果你在本地安装中从日志里获取邀请或重置链接，请设置 EMAIL_LOG_BODY=true。" },
  },
  {
    id: "readiness-logs-metrics", date: "2026-12-15", edition: "community",
    title: { en: "Honest health checks, logs and metrics", zh: "更可靠的健康检查、日志与指标" },
    summary: { en: "The API separates liveness from readiness, logs as structured JSON with a request id, and exposes scheduler and delivery counters for Prometheus.", zh: "API 区分了存活与就绪检查，日志改为带请求 ID 的结构化 JSON，并提供供 Prometheus 抓取的调度与投递计数器。" },
    points: [
      { en: "GET /live answers when the process is up, while GET /ready checks the database and, on Docker and Node, whether the scheduler ticked recently: with Postgres stopped, readiness fails while liveness still passes. /health keeps its old answer, up whenever the process is.", zh: "GET /live 只表示进程存活；GET /ready 会检查数据库，在 Docker 和 Node 上还会检查调度器最近是否运行过：Postgres 停机时就绪检查失败，存活检查仍然通过。/health 保持原样，进程存活即返回正常。" },
      { en: "Docker healthchecks now use readiness, so a container whose database or scheduler is stuck is reported unhealthy instead of passing.", zh: "Docker 健康检查现在使用就绪检查，数据库或调度器卡住的容器会被报告为不健康，而不是继续假装正常。" },
      { en: "Logs are one JSON object per line, and API errors carry the request id that the response returns in its x-request-id header.", zh: "日志每行一个 JSON 对象；接口报错会带上响应头 x-request-id 返回的同一个请求 ID。" },
      { en: "GET /internal/metrics (with the cron secret) serves Prometheus counters for claimed and queued checks, check outcomes by type, delivery retries and exhaustion, credit and email denials, unreachable probes and queue depth.", zh: "GET /internal/metrics（需带定时任务密钥）以 Prometheus 格式提供计数器：已租约和已入队的检测、各类型检测结果、投递重试与放弃、额度与邮件拦截、不可达的探针和队列深度。" },
      { en: "Probes answer /live and /ready too — ready only when they can accept signed checks — and serve their own counters at /metrics to callers holding the probe secret.", zh: "探针也提供 /live 和 /ready，只有能接受签名检测时才报告就绪，并在 /metrics 向持有探针密钥的调用方提供自己的计数器。" },
    ],
    cloud: { en: "The hosted service gets the same readiness endpoints and structured logs; there, readiness is the database answer (the platform runs the scheduler), and the in-memory counters restart with the worker, complementing platform analytics.", zh: "托管服务同样获得就绪接口和结构化日志；其中就绪以数据库响应为准（调度由平台触发），内存计数器会随 Worker 重启而重置，与平台分析互补。" },
    link: { href: "/docs/self-host", label: { en: "Read the self-hosting docs", zh: "阅读自托管文档" } },
  },
  {
    id: "probe-resource-limits", date: "2026-12-15", edition: "community",
    title: { en: "Safer probe resource limits", zh: "更安全的探针资源限制" },
    summary: { en: "External probes now refuse oversized replies, repeated signed requests and excess concurrent checks.", zh: "外部探针现在会拒绝过大的回复、重复使用的签名请求以及过多的并发检测。" },
    points: [
      { en: "Database checks stop reading replies after 64 KiB, and WebSocket checks bound the memory used while a frame is incomplete.", zh: "数据库检测读取回复超过 64 KiB 后会停止，WebSocket 检测也限制了等待完整帧时使用的内存。" },
      { en: "Node probes leave enough time for checks nearing the 30 second limit, reject work beyond 64 concurrent checks, and reject exact replays of signed requests.", zh: "Node 探针为接近 30 秒上限的检测留出足够时间，超过 64 个并发检测时会拒绝新请求，并拒绝重复使用的确切签名请求。" },
    ],
    upgrade: { en: "Update every remote probe together with the application; the scheduler now adds a fresh nonce to each signed probe request.", zh: "升级应用时请一并更新所有远程探针；调度器现在会为每个签名探针请求加入新的随机值。" },
  },
  {
    id: "idempotent-creates", date: "2026-12-15", edition: "community",
    title: { en: "Retry-safe creates with Idempotency-Key", zh: "带 Idempotency-Key 的安全重试" },
    summary: { en: "Create requests can carry an Idempotency-Key, so a retry after a dropped connection returns the first result instead of making a duplicate.", zh: "创建请求可以携带 Idempotency-Key，断线后重试会返回第一次的结果，不会再创建一份重复记录。" },
    points: [
      { en: "POST /monitors, /projects, /incidents, /channels, /status-pages, /workspaces and /maintenance accept an Idempotency-Key header; send the same key and body when retrying.", zh: "POST /monitors、/projects、/incidents、/channels、/status-pages、/workspaces 和 /maintenance 接受 Idempotency-Key 请求头，重试时发送相同的键和请求体即可。" },
      { en: "A retry answers with the original response (marked Idempotency-Replayed: true); the same key with a different body is refused, and a duplicate that arrives mid-request is asked to retry.", zh: "重试会返回原响应（带 Idempotency-Replayed: true）；同一键配不同请求体会遭到拒绝，请求进行中的重复请求会被提示重试。" },
      { en: "The monitor limit a plan sets is now checked together with the write, so two requests racing at the limit cannot both get through.", zh: "计划中的监控数量上限现在与写入一并检查，两条同时到达上限的请求不会都通过。" },
    ],
    cloud: { en: "On the hosted service the same keys are honoured, scoped to the calling credential and workspace.", zh: "在托管服务上同样支持这些键，并按调用凭据和工作区隔离。" },
    link: { href: "/docs/api", label: { en: "Read the API docs", zh: "阅读 API 文档" } },
  },
  {
    id: "heartbeat-token-and-manual-check-limits", date: "2026-12-15", edition: "community",
    title: { en: "Safer heartbeat tokens and manual checks", zh: "更安全的心跳令牌与手动检测" },
    summary: { en: "Heartbeat ping tokens are shown only to workspace owners and admins, manual checks are rate limited, and monitors can no longer alert through another project's channels.", zh: "心跳令牌只显示给工作区所有者和管理员，手动检测增加了频率限制，监控也不能再通过其他项目的通知渠道报警。" },
    points: [
      { en: "Members who are not owners or admins, and API keys acting for them, no longer receive a usable heartbeat token in monitor lists or details.", zh: "非所有者或管理员的成员、以及以他们身份调用的 API 密钥，在监控列表和详情中不再拿到可用的心跳令牌。" },
      { en: "Heartbeat ping requests are rate limited per token and per address, and manual checks are limited to 20 per 10 minutes for each user.", zh: "心跳请求按令牌和来源地址限流；每位用户每 10 分钟最多发起 20 次手动检测。" },
      { en: "A manual check from a probe region that cannot be reached no longer spends credits, because no check was attempted.", zh: "手动检测所选区域的探针无法连接时不再扣积分，因为那次没有真正执行检测。" },
      { en: "Creating, editing, importing or bulk-assigning a monitor with an alert channel from another project is refused, and existing monitors no longer alert through such channels.", zh: "新建、编辑、导入或批量设置监控时引用其他项目的通知渠道会被拒绝，已有监控也不会再通过这类渠道报警。" },
    ],
    upgrade: { en: "A monitor that was linked to an alert channel in another project stops alerting through it after the upgrade; open the monitor and choose channels from its own project.", zh: "升级后，关联了其他项目告警渠道的监控项将不再通过该渠道告警；请打开该监控项，改选本项目内的渠道。" },
  },
  {
    id: "project-data-integrity", date: "2026-12-15", edition: "community",
    title: { en: "Stronger project data integrity", zh: "加强项目数据完整性" },
    summary: { en: "Workspace creation and incident updates are atomic, and the database now enforces which project each resource belongs to.", zh: "工作区创建和事件更新现在具有原子性，数据库也会强制校验资源所属的项目。" },
    points: [
      { en: "A failure while creating a workspace no longer leaves part of that workspace behind.", zh: "创建工作区时若发生失败，不会再留下残缺的工作区数据。" },
      { en: "An incident's status and its audit update are now written together, so one cannot appear without the other.", zh: "事件状态和对应的审计更新现在会一起写入，不会再只出现其中一项。" },
      { en: "Monitors, incidents, status pages and maintenance windows always belong to a project in their own workspace, which keeps project-scoped views and badges accurate.", zh: "监控、事件、状态页和维护窗口始终归属于本工作区内的项目，确保按项目查看的页面和状态统计准确。" },
      { en: "A status-page slug taken at the same moment is reported as already taken instead of causing a server error.", zh: "如果状态页 slug 在同一时刻被占用，现在会正确提示已被占用，而不会出现服务器错误。" },
    ],
  },
  {
    id: "oauth-consent-hardening", date: "2026-12-15", edition: "community",
    title: { en: "Safer agent authorization", zh: "更安全的 Agent 授权" },
    summary: { en: "Agent authorization now starts with the narrowest access and checks where the browser is sent afterwards.", zh: "Agent 授权现在默认从最窄的访问范围开始，并会检查授权后浏览器被送往的地址。" },
    points: [
      { en: "The access picker starts on Selected projects; whole workspaces and all workspaces remain available only when you choose them.", zh: "访问范围选择器现在默认选中“选定的项目”；只有主动选择时，才会授权整个工作区或所有工作区。" },
      { en: "After consent, the browser only follows the redirect target requested for that client; an unexpected answer shows an error instead of navigating.", zh: "同意授权后，浏览器只会前往该客户端请求的回调地址；如果应答不符，会显示错误而不是继续跳转。" },
      { en: "An authorization covering every workspace no longer acts in an arbitrary one: the workspace must be chosen explicitly for API and MCP calls.", zh: "覆盖所有工作区的授权不再在任意一个工作区中操作：API 和 MCP 调用必须明确选择工作区。" },
    ],
    link: { href: "/docs/mcp", label: { en: "Read the MCP docs", zh: "阅读 MCP 文档" } },
  },
  {
    id: "workspace-role-matrix", date: "2026-12-15", edition: "community",
    title: { en: "Clear workspace role boundaries", zh: "明确的工作区角色边界" },
    summary: { en: "Creating projects, status pages and maintenance windows now consistently requires the owner or admin role.", zh: "创建项目、状态页和维护窗口现在统一要求所有者或管理员角色。" },
    points: [
      { en: "Members can continue day-to-day monitoring and incident response, while owners and admins manage workspace structure, public status pages and alert suppression.", zh: "成员仍可处理日常监控和事件响应；工作区结构、公开状态页和告警抑制则由所有者及管理员管理。" },
      { en: "Muting or unmuting a server's alerts follows the same rule as other maintenance windows.", zh: "静音或解除服务器告警遵循与其他维护窗口相同的规则。" },
      { en: "The API reference now includes the resource role matrix, including what project-scoped API keys and agents may do.", zh: "API 参考现在包含资源角色矩阵，并说明项目受限 API 密钥和智能体的权限。" },
    ],
    link: { href: "/docs/api#permissions", label: { en: "Read the permission matrix", zh: "阅读权限矩阵" } },
  },
  {
    id: "alert-channel-permissions", date: "2026-12-15", edition: "community",
    title: { en: "Alert channel permissions", zh: "告警渠道权限收紧" },
    summary: { en: "Creating an alert channel or sending a test message now needs the owner or admin role.", zh: "创建告警渠道或发送测试消息现在需要所有者或管理员角色。" },
    points: [
      { en: "Members can still read channels and rename, pause or resume existing ones, but adding a destination and triggering an outbound test are limited to owners and admins.", zh: "成员仍可查看渠道，并重命名、暂停或恢复现有渠道，但添加投递目标和触发对外测试发送仅限所有者和管理员。" },
    ],
    link: { href: "/docs/api", label: { en: "Read the API docs", zh: "阅读 API 文档" } },
  },
  {
    id: "docker-build-migration-check", date: "2026-12-15", edition: "community",
    title: { en: "Docker builds now check migrations", zh: "Docker 构建现在会校验迁移" },
    summary: { en: "Building the Docker image from source fails when its bundled database upgrades are out of date, and database upgrades no longer wait forever.", zh: "从源码构建 Docker 镜像时，如果内置的数据库升级步骤已过期，构建会失败；数据库升级也不再无限等待。" },
    points: [
      { en: "The Docker build checks the bundled database upgrade steps against the source instead of quietly generating a different set inside the image.", zh: "Docker 构建会用源码校验内置的数据库升级步骤，不再在镜像里悄悄生成另一套。" },
      { en: "A database upgrade waits at most 30 seconds for another one to finish and gives up on a single step after 5 minutes, instead of blocking every later start.", zh: "数据库升级最多等 30 秒让另一场升级结束，单个步骤最多执行 5 分钟，不再阻塞之后每一次启动。" },
    ],
    cloud: { en: "The hosted service runs database upgrades through the same bounded path, so a stuck upgrade there fails instead of blocking later ones.", zh: "托管服务走的是同一条带上限的升级路径，卡住的升级在那边也会失败，而不是阻塞后续升级。" },
    upgrade: { en: "Anyone building the Docker image from source may need to refresh the bundled database upgrade steps once before the build passes again.", zh: "从源码构建 Docker 镜像的人可能需要先刷新一次内置的数据库升级步骤，构建才会再次通过。" },
  },
  {
    id: "scheduler-reliability", date: "2026-12-15", edition: "community",
    title: { en: "More reliable check scheduling", zh: "更可靠的检测调度" },
    summary: { en: "Concurrent checks, alert backlogs and shutdowns no longer lose monitor state or claimed work.", zh: "并发检测、告警积压和进程停止不再丢失监控状态或已认领的检测。" },
    points: [
      { en: "Manual and scheduled checks that finish at the same time now update failure and recovery streaks in order, so incidents open after the intended number of failures.", zh: "手动检测和定时检测同时完成时，现在会按顺序更新失败与恢复计数，事件会在达到预期失败次数后才开启。" },
      { en: "Backlogs of failed alert deliveries, repeats and escalations now drain in several batches per tick instead of a single small batch.", zh: "发送失败的告警、重复提醒和升级通知现在每次调度会分批清理积压，不再每轮只处理一小批。" },
      { en: "Retention cleanup runs when the scheduler starts again, even if it missed the first minute of an hour.", zh: "即使调度器错过了整点后的第一分钟，数据保留清理恢复后也会及时运行。" },
      { en: "Stopping the self-hosted process hands unstarted claimed checks back immediately instead of leaving them waiting until their next interval.", zh: "停止自托管进程时，尚未开始但已认领的检测会立即交还，不再等到下一个检测间隔。" },
    ],
  },
  {
    id: "tighter-private-target-checks", date: "2026-12-15", edition: "community",
    title: { en: "Tighter private-target checks", zh: "更严格的内网目标检查" },
    summary: { en: "A few paths that could reach a private address or leak a message were closed.", zh: "修复了几处可能连到内网地址或泄露告警内容的路径。" },
    points: [
      { en: "WebSocket checks refuse a private or internal target before connecting, on every platform.", zh: "WebSocket 检测现在会在连接前拒绝私有或内部目标，所有平台一致。" },
      { en: "Alert messages are no longer resent when a provider redirects a webhook to a different site.", zh: "当服务商把 webhook 重定向到其他站点时，告警内容不再被重复发送。" },
      { en: "A check whose type the checker does not support now counts as failed instead of healthy.", zh: "检测器不支持的检测类型现在会记为失败，不再误报为正常。" },
    ],
  },
  {
    id: "status-pages-all-projects", date: "2026-12-11", edition: "community",
    title: { en: "Status pages and hourly uptime in one request", zh: "一次请求读取状态页和每小时可用率" },
    summary: { en: "The status page list works across all projects, and the monitor list carries uptime for each of the last 24 hours.", zh: "状态页列表现在可以跨所有项目读取，监控列表也带上了最近 24 小时每小时的可用率。" },
    points: [
      { en: "GET /status-pages with x-project-id: all returns the status pages of every project you may read.", zh: "带 x-project-id: all 请求 GET /status-pages，会返回你有权查看的所有项目中的状态页。" },
      { en: "GET /monitors adds hourly: the share of passed checks in each of the last 24 hours, so uptime bars show real results instead of latency samples.", zh: "GET /monitors 新增 hourly 字段，给出最近 24 小时每小时检测通过的比例，可用率条据此显示真实结果，而不是延迟采样。" },
      { en: "The mobile app opens the Status tab without asking each project in turn.", zh: "移动端打开状态页标签时，不再逐个项目依次请求。" },
    ],
    link: { href: "/docs/api", label: { en: "Read the API docs", zh: "阅读 API 文档" } },
  },
  {
    id: "open-incidents-in-list", date: "2026-12-11", edition: "community",
    title: { en: "Every open incident in the list", zh: "事件列表包含所有未解决事件" },
    summary: { en: "The incident list now includes open incidents that are older than the newest 100.", zh: "事件列表现在也会返回比最新 100 条更早、但仍未解决的事件。" },
    points: [
      { en: "GET /incidents returns the newest 100 incidents, then any older ones that are still open, so an app no longer has to ask each project separately to find them.", zh: "GET /incidents 先返回最新的 100 个事件，再附上更早但仍未解决的事件，应用不必再逐个项目请求来找出它们。" },
      { en: "The mobile app loads its home screen with fewer requests, which also takes load off the server.", zh: "移动端加载首页所需的请求更少，服务器负担也随之减轻。" },
    ],
    link: { href: "/docs/api", label: { en: "Read the API docs", zh: "阅读 API 文档" } },
  },
  {
    id: "servers-in-all-projects", date: "2026-12-11", edition: "community",
    title: { en: "Servers in the All projects view", zh: "“全部项目”视图可列出服务器" },
    summary: { en: "The server list can now be read across every project at once, like monitors and incidents.", zh: "服务器列表现在也能像监控和事件一样，一次读取所有项目的数据。" },
    points: [
      { en: "GET /servers with x-project-id: all returns the servers of every project you may read, each with its projectId.", zh: "带 x-project-id: all 请求 GET /servers，会返回你有权查看的所有项目中的服务器，每台都带有 projectId。" },
      { en: "Server details, settings and the agent key still need a project to be chosen.", zh: "查看服务器详情、修改设置和获取探针密钥仍需先选定项目。" },
    ],
    link: { href: "/docs/api", label: { en: "Read the API docs", zh: "阅读 API 文档" } },
  },
  {
    id: "passkey-sign-in", date: "2026-12-11", edition: "community",
    title: { en: "Sign in with a passkey", zh: "通行密钥登录" },
    summary: { en: "Sign in with Face ID, Touch ID, Windows Hello or a security key instead of typing a password.", zh: "可以用 Face ID、Touch ID、Windows Hello 或安全密钥登录，不必再输入密码。" },
    points: [
      { en: "Add and remove passkeys under Account; adding one needs a verified email address and a sign-in from the last day.", zh: "在“账户”页面添加或移除通行密钥；添加前需要已验证邮箱，并在最近一天内登录过。" },
      { en: "The sign-in page has a passkey button, and browsers that support it also offer saved passkeys in the email field.", zh: "登录页新增通行密钥按钮；支持的浏览器还会在邮箱输入框的自动填充中列出已保存的通行密钥。" },
      { en: "Signing in with a passkey needs no two-step verification: the passkey already counts as a second factor.", zh: "用通行密钥登录时无需两步验证，通行密钥本身就算第二重验证。" },
      { en: "A passkey must be stored on the device and confirm it is you with a fingerprint, face or PIN; older security keys that cannot do both are refused.", zh: "通行密钥必须保存在设备上，并通过指纹、面容或 PIN 确认本人；做不到这两点的旧款安全密钥会被拒绝。" },
    ],
    upgrade: { en: "Passkeys are tied to the host name in WEB_ORIGIN: if that host changes later, users must add their passkeys again.", zh: "通行密钥绑定 WEB_ORIGIN 中的主机名；以后若更换该主机名，用户需要重新添加通行密钥。" },
  },
  {
    id: "delete-server-with-monitor", date: "2026-12-04", edition: "community",
    title: { en: "Deleting a server's monitor deletes the server", zh: "删除服务器的监控会一并删除服务器" },
    summary: {
      en: "A server no longer stays in the Servers list after its monitor is deleted from the Monitors page.",
      zh: "在监控页面删除服务器对应的监控后，该服务器不会再留在服务器列表里。",
    },
    points: [
      { en: "Deleting a server's monitor, on its own or in a bulk delete, now removes the server and its metrics as well, the same as deleting the server from the Servers page.", zh: "无论单独删除还是批量删除服务器对应的监控，服务器及其指标数据都会一起删除，效果与在服务器页面删除服务器相同。" },
      { en: "If the agent on that machine keeps reporting, the server is registered again on its next report, with a new monitor.", zh: "如果该机器上的 Agent 仍在上报，下一次上报时服务器会重新注册，并带有新的监控。" },
    ],
  },
  {
    id: "bulk-progress-incident-count", date: "2026-12-01", edition: "community",
    title: { en: "Smaller improvements", zh: "细节改进" },
    summary: {
      en: "Bulk actions on monitors show that they are running, and the sidebar incident count follows status changes.",
      zh: "批量操作监控时会显示进度，侧边栏的事件数量也会随状态变化及时更新。",
    },
    points: [
      { en: "Deleting, pausing or resuming several monitors at once now shows the action in progress on its button until it finishes.", zh: "批量删除、暂停或恢复监控时，按钮会显示正在进行的操作，直到完成为止。" },
      { en: "Resolving an incident, or posting any status update to it, updates the incident count in the sidebar straight away instead of after the next page change.", zh: "解决事件或发布状态更新后，侧边栏的事件数量会立即更新，不必等到切换页面。" },
    ],
  },
  {
    id: "default-repeat-escalation", date: "2026-11-28", edition: "community",
    title: { en: "Default repeat and escalation rules", zh: "默认重复提醒与升级规则" },
    summary: { en: "Set repeat and escalation once for the workspace, and give a project its own rules only where it needs them.", zh: "在工作区统一设置一次重复提醒与升级，只有需要的项目才单独设置。" },
    points: [
      { en: "In the All projects view, Alerting now shows the default repeat and escalation rules, which every project without its own settings follows.", zh: "在“所有项目”视图下，告警页面会显示默认的重复提醒与升级规则，没有单独设置的项目都按它执行。" },
      { en: "In a project, switch off \"Use the workspace default\" to give it its own rules; switch it back on to follow the default again.", zh: "在项目中关闭“使用工作区默认设置”即可单独设置；重新打开就会恢复使用默认规则。" },
      { en: "The default can only escalate to workspace-wide channels, since it applies to every project.", zh: "默认规则会作用于所有项目，因此只能升级到工作区级的渠道。" },
      { en: "Projects that already had repeats or escalation keep them as their own settings.", zh: "已经设置过重复提醒或升级的项目会保留原有设置，作为项目自己的规则。" },
    ],
    upgrade: { en: "Run the database migration.", zh: "需要运行数据库迁移。" },
  },
  {
    id: "browser-notifications-in-list", date: "2026-11-28", edition: "community",
    title: { en: "Browser notifications live in the channel list", zh: "浏览器通知统一放在渠道列表" },
    summary: {
      en: "The Alerting page no longer has a separate browser card; the Browser notifications channel is the one place to turn them on or off.",
      zh: "告警页不再有单独的浏览器通知卡片，浏览器通知只在渠道列表里开启或关闭。",
    },
    points: [
      { en: "The Browser notifications row has a switch for the browser you are using in place of Remove, and it stays in the list as Not enabled while it is off.", zh: "“浏览器通知”渠道行用当前浏览器的开关代替了“移除”按钮；关闭时它依然留在列表中，显示为“未启用”。" },
      { en: "If the browser has not allowed notifications, a dialog explains how to allow them.", zh: "如果浏览器尚未授权通知，会弹出对话框说明如何开启。" },
      { en: "Repeat and escalate now sits right under the channel list, and a long delivery log scrolls inside its own box.", zh: "“重复提醒与升级”移到了渠道列表正下方，发送记录过长时在自己的区域内滚动。" },
    ],
  },
  {
    id: "default-email-channel", date: "2026-11-28", edition: "community",
    title: { en: "Email alerts on by default", zh: "默认开启邮件告警" },
    summary: {
      en: "A workspace now starts with an Email channel that sends alerts to its owner's verified address, so a first monitor is never silent.",
      zh: "工作区现在默认带有一个邮件渠道，把告警发到所有者已验证的邮箱，第一个监控项也不会无声无息。",
    },
    points: [
      { en: "New workspaces get an Email channel for the owner's address, switched on for every new monitor; you can pause, edit or delete it like any other channel.", zh: "新建的工作区会得到一个发往所有者邮箱的邮件渠道，对每个新监控项默认开启，可以像其他渠道一样暂停、编辑或删除。" },
      { en: "If the owner has not verified their email yet, the channel is added as soon as they do.", zh: "如果所有者尚未验证邮箱，验证完成后会立刻补上这个渠道。" },
      { en: "Workspaces that had no channel at all were given the same Email channel; workspaces that already have a channel are left as they are.", zh: "没有任何渠道的现有工作区也补上了同样的邮件渠道；已有渠道的工作区保持不变。" },
    ],
    upgrade: {
      en: "Self-hosted installs need nothing extra for new workspaces. To give existing workspaces the channel, add an Email channel in Alerting.",
      zh: "自托管实例的新工作区无需额外操作。若要给现有工作区补上该渠道，请在“告警”页面添加一个邮件渠道。",
    },
  },
  {
    id: "alerting-all-projects", date: "2026-11-28", edition: "community",
    title: { en: "Alerting in the All projects view", zh: "“全部项目”视图下的告警" },
    summary: {
      en: "The Alerting page now opens when you view all projects, instead of asking you to pick one first.",
      zh: "查看“全部项目”时，告警页可以直接打开，不必先选择一个项目。",
    },
    points: [
      { en: "It lists every channel and delivery of the workspace, with the project each belongs to.", zh: "页面列出整个工作区的所有渠道和发送记录，并标明所属项目。" },
      { en: "You can add a workspace-wide channel from this view; a channel for one project still needs that project to be chosen.", zh: "可以在此视图添加工作区级渠道；仅用于某个项目的渠道仍需先选择该项目。" },
      { en: "Repeat and escalate settings stay per project, so they appear once you choose one.", zh: "重复提醒和升级设置仍按项目配置，选择项目后才会显示。" },
    ],
  },
  {
    id: "monitor-form-hints", date: "2026-11-27", edition: "community",
    title: { en: "A shorter monitor form", zh: "更简洁的监控项表单" },
    summary: {
      en: "The explanations under the fields of the monitor form now sit behind a ? icon, so the form is shorter to read.",
      zh: "监控项表单中字段下方的说明文字收进了 ? 图标，表单读起来更简洁。",
    },
    points: [
      { en: "Hover a ? icon, or focus it with the keyboard, to read what a field does, for example for JSON assertions, API steps, Successes before recovery and Depends on.", zh: "鼠标悬停或用键盘聚焦 ? 图标即可查看字段说明，例如 JSON 断言、API 步骤、恢复前需成功次数和依赖于。" },
    ],
  },
  {
    id: "browser-notifications-channel", date: "2026-11-28", edition: "community",
    title: { en: "Browser notifications get their own channel", zh: "浏览器通知拥有独立渠道" },
    summary: {
      en: "Alerts to browsers and alerts to phones are now two separate channels, so testing one no longer notifies the other.",
      zh: "浏览器通知和手机推送现在是两个独立渠道，测试其中一个不会再同时通知另一个。",
    },
    points: [
      { en: "The Mobile app channel now reaches phones only, and a new Browser notifications channel reaches the browsers your team has turned notifications on in.", zh: "“手机 App”渠道现在只通知手机，新的“浏览器通知”渠道则通知团队成员已开启通知的浏览器。" },
      { en: "Sending a test, and routing a monitor to one of them, affects only that kind of device.", zh: "发送测试以及把监控项指向其中一个渠道，只会影响对应类型的设备。" },
      { en: "A browser that was already turned on gets its own channel the next time an owner or admin opens Alerting.", zh: "已开启的浏览器会在所有者或管理员下次打开告警渠道页时自动获得自己的渠道。" },
    ],
    upgrade: {
      en: "Run the database migration. Browser notifications now use the browser channel type; a push channel no longer reaches browsers.",
      zh: "请运行数据库迁移。浏览器通知现在使用 browser 渠道类型，push 渠道不再通知浏览器。",
    },
  },
  {
    id: "browser-push-notifications", date: "2026-11-27", edition: "community",
    title: { en: "Browser push notifications", zh: "浏览器推送通知" },
    summary: {
      en: "Turn on alerts in this browser with one click and get incident notifications even when the tab is closed.",
      zh: "在告警渠道页一键开启本浏览器的通知，标签页关闭时也能收到事件提醒。",
    },
    points: [
      { en: "A new Browser notifications card at the top of Alerting shows whether this browser is on, and lets you turn it on, send a test or turn it off.", zh: "告警渠道页顶部新增“浏览器通知”卡片，显示本浏览器是否已开启，可开启、发送测试或关闭。" },
      { en: "The first time you turn it on, a channel is created for you.", zh: "首次开启时会自动创建对应的渠道。" },
      { en: "Clicking a notification opens the incident in the app.", zh: "点击通知会在应用中打开对应事件。" },
      { en: "If the browser has blocked notifications for the site, the card shows the settings address for your browser to copy, and turns back on by itself once you allow them.", zh: "如果浏览器已屏蔽此站点的通知，卡片会给出对应浏览器的设置地址供复制，允许后自动恢复可开启状态。" },
    ],
    cloud: { en: "Available on the hosted service with nothing to set up.", zh: "托管版无需任何设置即可使用。" },
    upgrade: {
      en: "Run the database migration, then set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY (generate them with scripts/gen-vapid-keys.mjs). Without them the card stays hidden.",
      zh: "先运行数据库迁移，再设置 VAPID_PUBLIC_KEY 和 VAPID_PRIVATE_KEY（用 scripts/gen-vapid-keys.mjs 生成）。未设置时该卡片不会显示。",
    },
    link: { href: "/docs/self-host#web-push", label: { en: "Set up browser push", zh: "配置浏览器推送" } },
  },
  {
    id: "alert-email-workspace", date: "2026-11-27", edition: "community",
    title: { en: "Workspace name in alert emails", zh: "告警邮件显示工作区名" },
    summary: {
      en: "Alert emails now say which workspace an incident belongs to, so mail from several workspaces is easy to tell apart.",
      zh: "告警邮件现在会写明事件属于哪个工作区，来自多个工作区的邮件一眼就能分清。",
    },
    points: [
      { en: "Down, recovery, reminder and escalation emails list the workspace name in the details table.", zh: "宕机、恢复、提醒和升级邮件的详情表中会列出工作区名称。" },
      { en: "The project is still named only when the workspace has more than one project, and the subject line is unchanged.", zh: "项目名仍然只在工作区有多个项目时显示，邮件主题保持不变。" },
    ],
  },
  {
    id: "usage-cards-team-skeleton", date: "2026-11-26", edition: "community",
    title: { en: "Roomier usage cards, tidier Alerting", zh: "用量卡片更宽松，告警页更整齐" },
    summary: { en: "The Plan & usage cards are no longer squeezed into one row, and the Team page shows a placeholder while it loads.", zh: "套餐与用量的卡片不再挤成一行，团队页加载时显示骨架屏。" },
    points: [
      { en: "Each allowance card stacks its label, figure, bar and note again, so long labels such as Servers no longer wrap one character per line.", zh: "每张额度卡片恢复为标签、数字、进度条、说明自上而下排列，“服务器”这类标签不再被挤成逐字换行。" },
      { en: "The reset date follows the interface language, for example 12月11日 in Chinese.", zh: "重置日期跟随界面语言，例如中文显示为“12月11日”。" },
      { en: "The Team member list and the Plan & usage page show grey placeholders while loading.", zh: "团队成员列表和“套餐与用量”页加载时显示灰色骨架屏。" },
      { en: "On the Alerting page only \"How alerts are sent\" stays in the side column; the delivery log and repeat settings line up under the channels on the left.", zh: "告警页的右侧栏只保留“告警如何发送”，发送记录和重复升级设置改为排在左侧渠道列表下方。" },
    ],
  },
  {
    id: "status-page-favicon", date: "2026-11-26", edition: "community",
    title: { en: "Status page logo loads again", zh: "状态页 logo 恢复显示" },
    summary: { en: "A status page that shows your website's icon instead of the OpenUptime brand no longer shows a broken image.", zh: "隐藏 OpenUptime 品牌、改用你网站图标的状态页，不再显示裂图。" },
    points: [
      { en: "The icon service moved its images to another host, which the status page blocked; both hosts are now allowed.", zh: "图标服务把图片换到了另一个域名，被状态页拦截了；现在两个域名都已放行。" },
    ],
  },
  {
    id: "refresh-to-latest-version", date: "2026-11-26", edition: "community",
    title: { en: "One refresh reaches the newest version", zh: "一次刷新更新到最新版" },
    summary: { en: "When another version is released while the update prompt is open, \"Refresh\" now loads the newest one instead of asking again after the reload.", zh: "更新提示还开着时又发布了新版本，点击“刷新”现在会直接更新到最新版，不会在刷新后再弹一次提示。" },
    points: [
      { en: "Refresh first checks for a newer version and waits up to five seconds for it to download; if it cannot, it applies the version it already has.", zh: "点击刷新时会先检查是否有更新的版本，最多等待五秒让它下载完成；下载不了就直接使用已有的版本。" },
    ],
  },
  {
    id: "skeleton-loading", date: "2026-11-26", edition: "community",
    title: { en: "Skeletons while pages load", zh: "页面加载显示骨架屏" },
    summary: { en: "Dashboard pages that showed a plain \"Loading…\" line now show a grey placeholder in the shape of the page.", zh: "之前只显示“加载中…”文字的后台页面，现在显示与页面形状一致的灰色骨架屏。" },
    points: [
      { en: "Monitor, incident and status page details, the status page list, alert channels and the delivery log, API keys, server setup and offline alerts, and the team invitation page all use the same placeholder.", zh: "监控、事件、状态页的详情页，状态页列表，告警渠道与发送记录，API 密钥，服务器接入与离线告警，以及团队邀请页，都使用同样的占位样式。" },
    ],
  },
  {
    id: "response-chart-scroll", date: "2026-11-26", edition: "community",
    title: { en: "Response time chart scrolls", zh: "响应时间图表可滚动" },
    summary: { en: "The response time chart no longer goes blank when a monitor has many recent checks.", zh: "监控的近期检测较多时，响应时间图表不再显示为空白。" },
    points: [
      { en: "Each check keeps a readable bar width; the chart shows as many of the newest checks as fit, and older ones are a scroll to the left.", zh: "每次检测的柱子保持可读的宽度；图表显示放得下的最新检测，更早的向左滚动查看。" },
      { en: "The time labels under the chart follow the part you are looking at, and the tooltip is no longer cut off at the edge of the chart.", zh: "图表下方的时间标签跟随当前看到的范围，悬停提示也不再被图表边缘截断。" },
      { en: "A long monitor URL in the incident's Affected components card now wraps instead of running over the status badge.", zh: "事件页“受影响组件”卡片里过长的监控地址现在会换行，不再盖住状态标签。" },
    ],
  },
  {
    id: "incident-false-alarm", date: "2026-11-26", edition: "community",
    title: { en: "Mark an incident as a false alarm", zh: "把事件标记为误报" },
    summary: { en: "When checks failed but your service was fine, such as a rate limit, you can stop the incident from counting against uptime.", zh: "检测失败但服务其实正常时（例如被限流），可以让这次事件不再计入可用率。" },
    points: [
      { en: "Open a resolved incident and choose Mark as false alarm with a short reason; its failed checks, back to the last healthy one, count as healthy.", zh: "打开已解决的事件，填写简短原因并选择“标记为误报”，其失败的检测（回溯到上一次正常检测）会按正常计算。" },
      { en: "A false alarm is hidden from status pages, feeds and monthly reports, and stays visible to your team with its reason.", zh: "误报不再显示在状态页、订阅源和月报中，团队内部仍可看到，并附有原因。" },
      { en: "Only owners and admins can do it, and Undo false alarm puts everything back.", zh: "仅所有者和管理员可以操作，点“撤销误报标记”即可恢复原状。" },
      { en: "A marked incident shows its reason in the side column under Details, instead of a tall banner above the update form.", zh: "已标记的事件在右侧“详情”下方显示原因，不再用更新表单上方的大横幅。" },
      { en: "Checks older than your workspace's retention period cannot be corrected, so mark false alarms while the details are still kept.", zh: "超出工作区保留期的检测无法修正，请在明细仍保留时标记误报。" },
    ],
    upgrade: { en: "Run the database migration (it adds columns to incident and check_result) before starting the new API.", zh: "启动新版 API 之前先运行数据库迁移（会给 incident 和 check_result 增加列）。" },
    link: { href: "/docs/api", label: { en: "Read the API docs", zh: "阅读 API 文档" } },
  },
  {
    id: "json-assertion-type-status", date: "2026-11-26", edition: "community",
    title: { en: "JSON assertions: value type and status", zh: "JSON 断言：值类型与状态码" },
    summary: { en: "A JSON assertion can insist on text, number or boolean, and can apply only to some response statuses.", zh: "JSON 断言可以指定值必须是文本、数字或布尔值，也可以只对部分状态码的响应生效。" },
    points: [
      { en: "Pick Text, Number or Boolean next to equals, does not equal or contains; without one, 200 still matches the text \"200\" and true matches \"true\", as before.", zh: "在“等于”“不等于”“包含”旁可选择“文本”“数字”或“布尔值”；不选时行为不变，200 仍能匹配文本 \"200\"，true 仍能匹配 \"true\"。" },
      { en: "When the monitor accepts a list such as 200,429, an assertion can be limited to statuses like 2xx, so a 429 reply without the field no longer fails it.", zh: "监控接受 200,429 这类状态码列表时，断言可以限定只对 2xx 等状态码生效，不带该字段的 429 响应不会再让它失败。" },
      { en: "The status limit only appears when the monitor accepts more than one status, so a monitor with a single expected status keeps a simpler form.", zh: "只有监控接受多个状态码时才显示状态码限制，只有一个期望状态码的监控表单保持简洁。" },
      { en: "The API takes the same options as type and status on each entry of jsonAssertions.", zh: "API 的 jsonAssertions 每一项也支持 type 和 status。" },
    ],
    upgrade: { en: "Update regional probes before using either option; until then a region reports that an upgrade is required.", zh: "使用这两个选项前需要先更新自建的区域探针，否则该区域会提示需要升级。" },
    link: { href: "/docs/api", label: { en: "Read the API docs", zh: "阅读 API 文档" } },
  },
  {
    id: "status-list-placement", date: "2026-11-26", edition: "community",
    title: { en: "Status list sits under Expected status", zh: "状态码列表紧贴期望状态码" },
    summary: { en: "Choosing “Custom list or range” now shows the list field right below Expected status instead of further down the form.", zh: "选择“自定义列表或范围”后，列表输入框直接显示在“期望状态码”下方，不再出现在表单靠后的位置。" },
    points: [
      { en: "The redirect destination field also moves up beside it, so the status settings stay together.", zh: "跳转目标字段也一并上移，状态相关的设置集中在一起。" },
    ],
  },
  {
    id: "check-bot-robots-policy", date: "2026-11-26", edition: "community",
    title: { en: "Check bot: robots.txt and blocking", zh: "检测机器人：robots.txt 与拦截" },
    summary: {
      en: "The check bot page now says that checks do not read robots.txt, and how a site owner can stop them.",
      zh: "检测机器人文档现在说明检测不读取 robots.txt，以及网站所有者如何让检测停止。",
    },
    points: [
      { en: "Checks request only the address a monitor owner entered and do not follow robots.txt rules.", zh: "检测只请求监控项所有者填写的地址，不遵守 robots.txt 规则。" },
      { en: "A site can have a monitor removed by writing to hi@openuptime.app, or refuse the requests by User-Agent or by their Web Bot Auth signature.", zh: "网站可以写信到 hi@openuptime.app 请求移除监控项，也可以按 User-Agent 或 Web Bot Auth 签名拒绝这些请求。" },
    ],
    link: { href: "/docs/bot#robots", label: { en: "Read about the check bot", zh: "阅读检测机器人说明" } },
  },
  {
    id: "web-bot-auth", date: "2026-11-25", edition: "community",
    title: { en: "HTTP checks sign their requests", zh: "HTTP 检测请求带签名" },
    summary: {
      en: "Sites behind a bot filter can verify that a check really comes from OpenUptime, with Web Bot Auth, instead of trusting a User-Agent or an IP range.",
      zh: "使用 Bot 过滤的网站可以通过 Web Bot Auth 验证检测请求确实来自 OpenUptime，而不必信任 User-Agent 或 IP 段。",
    },
    points: [
      { en: "HTTP checks, including every redirect they follow, carry Signature-Agent, Signature-Input and Signature headers (HTTP message signatures, Ed25519).", zh: "HTTP 检测（包括其跟随的每一次重定向）会带上 Signature-Agent、Signature-Input 和 Signature 请求头（HTTP 消息签名，Ed25519）。" },
      { en: "The public key is served, signed, at /.well-known/http-message-signatures-directory of the API origin.", zh: "公钥（带签名）发布在 API 来源的 /.well-known/http-message-signatures-directory。" },
      { en: "A new documentation page explains what the check bot does and how to allow it through a firewall.", zh: "新增一页文档，说明检测机器人做什么，以及如何在防火墙中放行。" },
    ],
    cloud: {
      en: "The hosted service signs checks from its API and from every probe region, with the key directory at https://openuptime.app/.well-known/http-message-signatures-directory. Its User-Agent is OpenUptime/0.1 (+https://openuptime.app/docs/bot), which links to that page.",
      zh: "托管服务的 API 和每个探针区域发出的检测都带签名，密钥目录位于 https://openuptime.app/.well-known/http-message-signatures-directory。检测请求的 User-Agent 为 OpenUptime/0.1 (+https://openuptime.app/docs/bot)，指向这份说明。",
    },
    upgrade: {
      en: "Signing is off until you set CHECK_SIGNING_KEY (an Ed25519 private key as a one-line JWK) and CHECK_SIGNATURE_AGENT (the https origin that serves the key directory), on the API and on any probe. Checks go out unsigned without them.",
      zh: "设置 CHECK_SIGNING_KEY（单行 JWK 形式的 Ed25519 私钥）和 CHECK_SIGNATURE_AGENT（提供密钥目录的 https 来源）之前不会签名，API 和各个探针都需要设置；不设置则检测不带签名。",
    },
    link: { href: "/docs/bot", label: { en: "Read about the check bot", zh: "阅读检测机器人文档" } },
  },
  {
    id: "alert-delivery-write-failures", date: "2026-11-20", edition: "community",
    title: { en: "Alerts survive a database write failure", zh: "数据库写入失败时告警仍会发出" },
    summary: {
      en: "A failure to log or queue a delivery no longer drops the alert or fails the request that triggered it.",
      zh: "记录或排队投递失败时，告警不再丢失，触发告警的请求也不会因此报错。",
    },
    points: [
      { en: "When delivery rows cannot be written, each channel is still sent directly under the same routing policy and email allowance, so a database problem does not turn an outage into a silent one.", zh: "投递记录写不进去时，仍会在相同的路由策略和邮件配额下直接发送，数据库出问题不会让一次故障变成无声的故障。" },
      { en: "A failed owner-language lookup falls back to English, and a failed channel lookup still notifies status page subscribers instead of failing the request.", zh: "读取工作区语言失败时会回退到英文；读取渠道失败时仍会通知状态页订阅者，而不是让请求报错。" },
      { en: "A manual check or a heartbeat ping no longer returns an error only because the alert history could not be written.", zh: "手动检测或心跳上报不会再仅因为告警历史写入失败而返回错误。" },
    ],
  },
  {
    id: "midnight-zero-padded", date: "2026-11-20", edition: "community",
    title: { en: "Midnight shows as 00:05 on a 24-hour clock", zh: "24 小时制下午夜显示为 00:05" },
    summary: {
      en: "Times just after midnight keep their leading zero in every browser language.",
      zh: "无论浏览器是什么语言，午夜过后的时间都会保留前导零。",
    },
    points: [
      { en: "On a language such as Japanese or Korean, a 24-hour clock used to show 0:05 for the first hour; it now shows 00:05, and a date shown with the time follows the same rule.", zh: "在日语或韩语等语言下，24 小时制以前会把凌晨一点前显示成 0:05；现在显示为 00:05，带日期的显示也遵循同一规则。" },
    ],
  },
  {
    id: "hourly-housekeeping-isolation", date: "2026-11-20", edition: "community",
    title: { en: "Hourly cleanup failures stay contained", zh: "整点清理失败不再连累其他任务" },
    summary: {
      en: "A failed hourly cleanup stays contained instead of skipping the five-minute work that follows it.",
      zh: "整点清理失败不会再连带跳过排在它后面的每五分钟任务。",
    },
    points: [
      { en: "When the hourly purge fails, the five-minute work after it — stuck-transaction cleanup, maintenance reminders, monthly reports and edition-specific tasks — still runs in the same scheduled invocation.", zh: "整点清理失败时，排在它后面的每五分钟任务——卡住事务清理、维护提醒、月度报告和版本特有任务——仍会在本次调度中执行。" },
      { en: "The failure is logged and no longer ends the scheduled run with an unhandled rejection.", zh: "失败会写入日志，不再让本次定时任务以未处理的异常结束。" },
    ],
  },
  {
    id: "heartbeat-token-index", date: "2026-11-20", edition: "community",
    title: { en: "Heartbeat pings stay fast as monitors grow", zh: "监控数量增长后心跳上报依然快" },
    summary: {
      en: "A heartbeat ping now finds its monitor through an index instead of scanning the monitor table.",
      zh: "心跳上报现在通过索引找到对应的监控，不再扫描整张监控表。",
    },
    points: [
      { en: "Resolving a heartbeat token no longer scans the whole monitor table as the number of monitors grows.", zh: "随着监控数量增长，按心跳 token 查找监控不再扫描整张表。" },
    ],
    upgrade: {
      en: "The first upgrade past this version builds an index on the monitor table. On a large table the build blocks monitor writes while it runs, so upgrade in a quiet window.",
      zh: "升级到这个版本后第一次启动会为监控表建立索引。表很大时，建索引期间会阻塞监控写入，请在低峰时段升级。",
    },
  },
  {
    id: "keyboard-dialogs-choices", date: "2026-11-19", edition: "community",
    title: { en: "Dialogs and choices work from the keyboard", zh: "弹窗和选项支持键盘操作" },
    summary: {
      en: "Every dialog closes with Escape, and option rows such as check interval or role can be chosen with the arrow keys.",
      zh: "所有弹窗都可以按 Esc 关闭，检测间隔、角色等选项行可以用方向键选择。",
    },
    points: [
      { en: "Escape now closes any dialog, including the monitor form, and focus goes back to where you were.", zh: "按 Esc 可关闭任何弹窗（包括监控表单），焦点会回到打开前的位置。" },
      { en: "Option rows can be reached with Tab and changed with the arrow keys, Home and End; screen readers announce them as a group of choices.", zh: "选项行可以用 Tab 聚焦，再用方向键、Home 和 End 切换；读屏软件会把它们识别为一组单选项。" },
    ],
  },
  {
    id: "unreachable-address-crash", date: "2026-11-18", edition: "community",
    title: { en: "Unreachable addresses no longer stop the API", zh: "地址不可达时 API 不再退出" },
    summary: {
      en: "A self-hosted install keeps running when an alert webhook or a WebSocket monitor points at an address it cannot reach.",
      zh: "告警 Webhook 或 WebSocket 监控指向无法连通的地址时，自托管实例会照常运行。",
    },
    points: [
      { en: "An address the network turns down at once, such as an IPv6 address on a server without IPv6, used to stop the whole API process; now only that delivery or check fails and everything else carries on.", zh: "以前遇到网络当场拒绝的地址（比如在没有 IPv6 的服务器上连接 IPv6 地址），整个 API 进程都会退出；现在只有这次发送或检测失败，其他功能照常运行。" },
    ],
  },
  {
    id: "servers-list-alerts", date: "2026-11-18", edition: "community",
    title: { en: "Servers overview and offline alert settings", zh: "服务器总览与离线告警设置" },
    summary: {
      en: "The Servers page shows each machine's cores and memory, can hide every IP address and tag, and lets you choose how a server's offline alerts behave.",
      zh: "“服务器”页面会显示每台机器的核数和内存，可以一键隐藏所有 IP 地址和标签，还能设置服务器离线时如何告警。",
    },
    points: [
      { en: "The list opens with counts of servers online, running hot and offline, and can be searched by host name, IP or tag and filtered by tag; a server at 90% CPU, memory or disk is marked High usage, which is shown only and sends no alert.", zh: "列表顶部汇总在线、占用过高和离线的服务器数量，可以按主机名、IP 或标签搜索，也可以按标签筛选；CPU、内存或硬盘达到 90% 的服务器会标为“占用过高”，这只是提示，不会发告警。" },
      { en: "Each row and the side panel show the operating system, CPU cores and memory; the panel adds the last hour of CPU, memory and network, every IP address and every mount, and steps to the previous or next server.", zh: "每一行和侧边面板都会显示操作系统、CPU 核数和内存；侧边面板还会显示最近 1 小时的 CPU、内存和网络，所有 IP 地址和挂载点，并能切换到上一台或下一台服务器。" },
      { en: "The eye button masks every address and hides every tag on the list, the side panel and the server page, and is remembered in this browser.", zh: "眼睛按钮会遮住列表、侧边面板和详情页里的所有地址，并隐藏所有标签，设置记在当前浏览器里。" },
      { en: "On the server page and in the side panel you can turn offline alerts off and on, pick the channels they go to, and mute them for an hour; tags can now be edited on the server page.", zh: "在详情页和侧边面板里可以开关离线告警、选择发送的渠道，也可以静音 1 小时；详情页里现在也能修改标签。" },
      { en: "Resuming a paused heartbeat monitor no longer reports it as missed straight away; it gets a full interval to check in.", zh: "恢复已暂停的心跳监控时，不再立刻判定为错过心跳，而是等待一个完整的周期。" },
    ],
    link: { href: "/docs/servers", label: { en: "Read the server monitoring docs", zh: "阅读服务器监控文档" } },
  },
  {
    id: "server-install-name-tags-mcp", date: "2026-11-18", edition: "community",
    title: { en: "Name servers at install, add them via MCP", zh: "安装时命名服务器，并可通过 MCP 添加" },
    summary: {
      en: "Give a server its name and tags in the install command, and let an AI agent fetch that command and manage servers through MCP.",
      zh: "可以在安装命令里指定服务器的名称和标签，AI 助手也能通过 MCP 获取安装命令并管理服务器。",
    },
    points: [
      { en: "The Add server dialog has optional name and tags fields, which become --name and --tags in the command; without a name the server keeps showing its host name.", zh: "“添加服务器”对话框新增可选的名称和标签输入框，会作为 --name 和 --tags 写入命令；不填名称时仍显示主机名。" },
      { en: "Name and tags apply when the server first reports; after that, what you set on its page stays, even if the agent is reinstalled with other values.", zh: "名称和标签在服务器第一次上报时生效；之后以详情页里的设置为准，用其他值重新安装 agent 也不会覆盖。" },
      { en: "New MCP tools: get_server_install returns the install command with the project's key, and list_servers, get_server, update_server, delete_server and rotate_server_agent_key cover the rest.", zh: "新增 MCP 工具：get_server_install 返回带项目密钥的安装命令，list_servers、get_server、update_server、delete_server 和 rotate_server_agent_key 用于查看和管理服务器。" },
      { en: "Naming at install needs agent 0.1.6 or later; older agents keep reporting and register under the host name.", zh: "安装时命名需要 agent 0.1.6 或更新版本；旧版 agent 照常上报，并以主机名注册。" },
    ],
    link: { href: "/docs/servers#options", label: { en: "Read the install options", zh: "查看安装选项" } },
  },
  {
    id: "server-monitoring", date: "2026-11-18", edition: "community",
    title: { en: "Server monitoring", zh: "服务器监控" },
    summary: {
      en: "Install a small open-source agent on a Linux server with one command and see its CPU, memory, disks and network under Servers.",
      zh: "在 Linux 服务器上用一条命令安装开源的小型 agent，即可在“服务器”页面查看它的 CPU、内存、磁盘和网络。",
    },
    points: [
      { en: "The install command fetches the script and the agent from GitHub, so you can read both first; another command, shown on each server's page, removes everything it installed.", zh: "安装命令从 GitHub 获取安装脚本和 agent 程序，运行前可以先查看源码；每台服务器的详情页上还有一条卸载命令，可删除它安装的所有内容。" },
      { en: "The agent only sends metrics out, opens no port and cannot run commands sent from the dashboard, and the script checks its SHA-256 checksum before running it.", zh: "agent 只向外发送指标，不监听任何端口，也无法执行来自后台的命令；安装脚本会先核对它的 SHA-256 校验和再运行。" },
      { en: "Each server reports every mounted disk and every network interface with all of its IPv4 and IPv6 addresses.", zh: "每台服务器会上报所有已挂载的磁盘，以及每个网卡及其全部 IPv4 和 IPv6 地址。" },
      { en: "Click a server for a side panel with its current state, or open its page for charts over the last hour up to seven days.", zh: "点击服务器可在侧边面板查看当前状态，也可打开详情页查看最近 1 小时到 7 天的图表。" },
      { en: "A server that stops reporting raises an alert through the project's alert channels, like any heartbeat monitor.", zh: "服务器停止上报时，会像心跳监控一样通过项目的告警渠道发出告警。" },
    ],
    cloud: { en: "The free plan allows 3 servers per workspace and reports every 60 seconds; paid plans allow more servers and reporting every 30 seconds. Servers do not count toward the monitor limit.", zh: "免费套餐每个工作区最多 3 台服务器，每 60 秒上报一次；付费套餐可以添加更多服务器，并支持每 30 秒上报。服务器不占用监控数量。" },
    link: { href: "/docs/servers", label: { en: "Read the install and uninstall guide", zh: "阅读安装与卸载指南" } },
  },
  {
    id: "time-coverage-collapsed", date: "2026-11-17", edition: "community",
    title: { en: "Time coverage folds away", zh: "时间覆盖报告默认收起" },
    summary: { en: "The time coverage report on a monitor's page is now a single collapsed row that opens when you click it.", zh: "监控详情页上的时间覆盖报告现在收起为一行，点击后展开，再次点击即可收起。" },
    points: [
      { en: "Uptime, latency and recent checks now sit near the top of the monitor page instead of below a large report card.", zh: "可用率、延迟和最近检测结果回到监控页靠上的位置，不再被一张大的报告卡片挤到下方。" },
    ],
  },
  {
    id: "more-private-ipv6-refused",
    date: "2026-11-16",
    edition: "community",
    title: { en: "More private IPv6 addresses refused", zh: "拒绝更多内网 IPv6 地址" },
    summary: {
      en: "Monitors, alert webhooks and other outbound requests now refuse a few more IPv6 spellings and reserved ranges that can lead to a private address.",
      zh: "监控、告警 webhook 等出站请求现在会拒绝更多可能指向内网的 IPv6 写法和保留地址段。",
    },
    points: [
      { en: "These addresses are refused by default, like other private targets; ALLOW_PRIVATE_TARGETS=true still allows them.", zh: "与其他内网目标一样，这些地址默认会被拒绝；设置 ALLOW_PRIVATE_TARGETS=true 后仍可访问。" },
    ],
  },
  {
    id: "mobile-form-buttons",
    date: "2026-11-16",
    edition: "community",
    title: { en: "Form buttons reachable on phones", zh: "手机上可点到表单按钮" },
    summary: {
      en: "On narrow screens, the save and cancel buttons of dialogs such as Add channel are no longer hidden behind the bottom navigation bar.",
      zh: "在窄屏上，“添加渠道”等对话框的保存和取消按钮不再被底部导航栏遮住。",
    },
    points: [
      { en: "Dialogs that open as a sheet from the bottom of the screen now sit above the navigation bar.", zh: "从屏幕底部弹出的对话框现在显示在导航栏之上。" },
    ],
  },
  {
    id: "monitors-from-git", date: "2026-11-16", edition: "community",
    title: { en: "Manage monitors from Git", zh: "用 Git 管理监控项" },
    summary: { en: "A new example keeps a project's monitors in a JSON file in your repository and applies it from CI over the REST API.", zh: "新增一个示例：把项目的监控项保存在仓库里的 JSON 文件中，并在 CI 中通过 REST API 应用。" },
    points: [
      { en: "The plan lists what would be created, updated or deleted, and changes nothing; pull requests get it in the job summary.", zh: "plan 列出将要新建、修改或删除的监控项，不做任何改动；拉取请求会在任务摘要里看到它。" },
      { en: "Applying the same file twice gives the same result: the second run reports no changes.", zh: "同一个文件应用两次结果相同，第二次运行显示没有变更。" },
      { en: "Tokens are written as placeholders and filled in from the CI's secrets, so they never sit in the repository.", zh: "令牌以占位符写在文件里，由 CI 的密钥填入，不会出现在仓库中。" },
      { en: "Only monitors the file created are changed; deleting one that left the file needs an explicit flag, and monitors made in the app are never touched.", zh: "只会改动由该文件创建的监控项；删除已从文件移除的监控项需要显式参数，在应用里创建的监控项不会被改动。" },
    ],
    link: { href: "/docs/api#config-as-code", label: { en: "Read about managing monitors from Git", zh: "了解如何用 Git 管理监控项" } },
  },
  {
    id: "browser-check-example", date: "2026-11-16", edition: "community",
    title: { en: "Example browser sign-in check", zh: "浏览器登录检测示例" },
    summary: { en: "The repository now has a Playwright example that signs in to a site on a schedule in GitHub Actions and reports to a heartbeat monitor.", zh: "代码仓库新增一个 Playwright 示例：在 GitHub Actions 中定时登录网站，并向心跳监控上报结果。" },
    points: [
      { en: "It catches a sign-in that no longer works while every request still answers 200: a failed run sends no ping, so the heartbeat monitor opens an incident.", zh: "它能发现所有请求仍返回 200、但已经无法登录的情况：失败的运行不会发送心跳，心跳监控因此创建事件。" },
      { en: "The job summary names the step that failed, and a screenshot is kept; typed passwords, input values and the configured secrets are removed from the output.", zh: "任务摘要会写明失败的步骤，并保留截图；输入的密码、输入框的值和配置的密钥都会从输出中移除。" },
      { en: "The example's notes cover the GitHub Actions minutes a 15-minute schedule uses and what a built-in browser monitor would still need.", zh: "示例说明中估算了每 15 分钟运行一次所需的 GitHub Actions 分钟数，以及内置浏览器监控还需要解决的问题。" },
    ],
  },
  {
    id: "icmp-ping-monitors", date: "2026-11-16", edition: "community",
    title: { en: "ICMP ping monitors", zh: "ICMP Ping 监控" },
    summary: { en: "A self-hosted install can now check that a host answers ping, from its own server or from your probes.", zh: "自托管部署现在可以检测主机是否响应 ping，可以从自己的服务器发起，也可以从你的探针发起。" },
    points: [
      { en: "A ping monitor sends one ICMP echo request to a hostname or IP address per run and records the round trip as its latency.", zh: "Ping 监控每次检测向主机名或 IP 地址发送一次 ICMP 回显请求，并把往返时间记为延迟。" },
      { en: "The published Docker image can send ping as it is; the ping type appears in the form only where the server can send it.", zh: "发布的 Docker 镜像可以直接发送 ping；只有服务器能发送 ping 时，表单中才会出现这个类型。" },
      { en: "A checker that cannot send ping records nothing instead of opening an incident, and a probe that cannot shows its region as unreachable.", zh: "无法发送 ping 的检测方不会记录结果，也不会因此创建事件；无法发送 ping 的探针会把所在区域显示为无法连接。" },
      { en: "Ping monitors imported from UptimeRobot and Uptime Kuma now become ping monitors instead of being skipped.", zh: "从 UptimeRobot 和 Uptime Kuma 导入的 Ping 监控现在会转换为 ping 监控，不再被跳过。" },
    ],
    cloud: { en: "Not available on the hosted service, which cannot send ICMP; check a TCP port instead.", zh: "托管服务无法发送 ICMP，因此不提供此功能；请改为检测 TCP 端口。" },
    upgrade: { en: "Update your own probes before checking a ping monitor from them: an older probe refuses the check and its region shows as unreachable.", zh: "从自建探针检测 ping 监控前，请先更新探针：旧版探针会拒绝这类检测，对应区域会显示为无法连接。" },
    link: { href: "/docs/ping", label: { en: "Read the ping monitor docs", zh: "阅读 Ping 监控文档" } },
  },
  {
    id: "multi-step-api-checks", date: "2026-11-16", edition: "community",
    title: { en: "Multi-step API checks", zh: "多步骤 API 检测" },
    summary: { en: "An HTTP monitor can run up to 5 more requests in order, passing a token or an id from one answer to the next request.", zh: "HTTP 监控可以再按顺序发出最多 5 个请求，把上一个响应中的令牌或 ID 传给下一个请求。" },
    points: [
      { en: "Read a value from a JSON answer or a response header and use it as {{name}} in a later step's path, query, headers or body.", zh: "从 JSON 响应或响应头中读取一个值，在后续步骤的路径、查询参数、请求头或请求体中以 {{name}} 使用。" },
      { en: "Each step has its own expected status and JSON assertions; the error and the incident name the step that failed and list every request with its time.", zh: "每个步骤都有自己的期望状态码和 JSON 断言；错误信息和事件会写明失败的步骤，并列出每个请求及其耗时。" },
      { en: "Values read during a run are removed from errors, diagnoses and alerts, and a value can never change the host a request goes to.", zh: "检测中读到的值会从错误信息、诊断和告警中移除，而且这些值永远不能改变请求发往的主机。" },
      { en: "The monitor's timeout covers the whole run, and a run counts as one check in each region.", zh: "监控的超时时间覆盖整次检测，一次检测在每个区域只算一次。" },
    ],
    upgrade: { en: "Update self-hosted regional probes before adding steps to a monitor checked from them; older probes refuse the check.", zh: "在为由自托管地区探针检测的监控添加步骤之前，先更新这些探针，旧版探针会拒绝这类检测。" },
    link: { href: "/docs/api-steps", label: { en: "Read the multi-step API check docs", zh: "阅读多步骤 API 检测文档" } },
  },
  {
    id: "incident-diagnostics", date: "2026-11-16", edition: "community",
    title: { en: "See what a failing check saw", zh: "查看失败检测看到的内容" },
    summary: { en: "An automatic incident now keeps what each region saw on the check that opened it, so the cause is often clear without reproducing the failure.", zh: "自动创建的事件现在会保存触发它的那次检测在各个地区看到的内容，很多时候不用复现故障就能看出原因。" },
    points: [
      { en: "The incident page names the kind of failure: name lookup, connection, TLS, timeout, an unexpected HTTP response or a content check that did not hold.", zh: "事件页面会标明失败类型：域名解析、连接、TLS、超时、HTTP 响应不符合预期，或内容校验未通过。" },
      { en: "It lists every region's result, the redirect chain, the time to first byte and in total, and a short list of response headers such as server, content type and CDN cache.", zh: "页面列出每个地区的结果、重定向链、首字节时间和总耗时，以及服务器、内容类型、CDN 缓存等少量响应头。" },
      { en: "When the response was wrong, the start of its body is kept as plain text, with the monitor's own credentials, cookies and values that look like secrets removed.", zh: "响应不对时会以纯文本保存正文开头，并移除监控自身的凭据、Cookie 以及看起来像密钥的值。" },
      { en: "This stays inside the workspace: status pages and webhook alerts do not include it.", zh: "这些内容只留在工作区内，状态页和 Webhook 告警都不会包含。" },
    ],
    upgrade: { en: "Update self-hosted regional probes to this version to get the details from each region; older probes still report their result and error.", zh: "自托管的地区探针需要更新到这个版本才能提供各地区的详细信息；旧版探针仍会上报结果和错误。" },
  },
  {
    id: "migration-troubleshooting-guides", date: "2026-11-16", edition: "community",
    title: { en: "Migration and troubleshooting guides", zh: "迁移与排障指南" },
    summary: { en: "Step-by-step guides for moving from UptimeRobot or Uptime Kuma, and for three problems that a status code alone does not explain.", zh: "新增从 UptimeRobot 或 Uptime Kuma 迁移的分步指南，以及三个仅看状态码无法解释的问题的排查指南。" },
    points: [
      { en: "The migration guides show how to export from each tool, what every monitor type becomes, and how to run both side by side before switching.", zh: "迁移指南介绍如何从各工具导出、每种监控类型会变成什么，以及切换前如何让两边并行运行。" },
      { en: "Troubleshooting guides cover a site that is down in one region only, a page that answers 200 but is broken, and DNS changes that have not reached every resolver yet.", zh: "排障指南涵盖只在某个地区故障、返回 200 但页面已坏，以及 DNS 变更尚未传到所有解析服务器这三种情况。" },
      { en: "The UptimeRobot and Uptime Kuma comparison pages now describe the direct import and link to the guides.", zh: "UptimeRobot 和 Uptime Kuma 对比页已改为介绍直接导入，并链接到对应的迁移指南。" },
    ],
    link: { href: "/docs/migrate-uptime-kuma", label: { en: "Read the Uptime Kuma migration guide", zh: "阅读 Uptime Kuma 迁移指南" } },
  },
  {
    id: "import-uptimerobot-uptime-kuma", date: "2026-11-16", edition: "community",
    title: { en: "Import from UptimeRobot and Uptime Kuma", zh: "从 UptimeRobot 和 Uptime Kuma 导入" },
    summary: { en: "Import an UptimeRobot getMonitors answer or an Uptime Kuma 1.x backup file as it is, and see before importing which monitors need setting up by hand.", zh: "直接导入 UptimeRobot getMonitors 的返回结果或 Uptime Kuma 1.x 备份文件，并在导入前看到哪些监控需要手动设置。" },
    points: [
      { en: "HTTP, keyword, port and heartbeat monitors carry over from both tools, plus DNS, push and simple JSON query monitors from Uptime Kuma.", zh: "两个工具的 HTTP、关键词、端口和心跳监控都能导入，Uptime Kuma 的 DNS、推送和简单 JSON 查询监控也可以。" },
      { en: "The preview names the file format and gives each skipped monitor a reason, such as ICMP ping, Docker or database monitors.", zh: "预览会显示识别出的文件格式，并为每个被跳过的监控说明原因，例如 ICMP Ping、Docker 或数据库监控。" },
      { en: "Each monitor keeps its original id, so importing the same file again skips what is already here.", zh: "每个监控都保留原工具中的 ID，再次导入同一个文件时会跳过已经存在的监控。" },
      { en: "Settings that do not carry over, such as alert contacts, notifications, proxies and ignored certificate errors, are listed per monitor instead of being dropped silently.", zh: "无法导入的设置，例如告警联系人、通知、代理和忽略证书错误，会逐个监控列出，而不是悄悄丢弃。" },
    ],
    link: { href: "/docs/migrate-uptimerobot", label: { en: "Read the UptimeRobot migration guide", zh: "阅读 UptimeRobot 迁移指南" } },
  },
  {
    id: "keyword-patterns", date: "2026-11-15", edition: "community",
    title: { en: "Match keywords with regular expressions", zh: "关键词支持正则表达式" },
    summary: { en: "HTTP and WebSocket monitors can check the response against a regular expression, not only a fixed piece of text.", zh: "HTTP 和 WebSocket 监控除了查找固定文本，还可以用正则表达式检查响应内容。" },
    points: [
      { en: "Choose “must match pattern” or “must not match pattern” next to the keyword and enter an expression such as \"version\":\\s*\"2\\.", zh: "在关键词旁选择“须匹配正则”或“不得匹配正则”，再填写表达式，例如 \"version\":\\s*\"2\\.。" },
      { en: "Patterns use RE2 syntax; start one with (?i) to ignore case.", zh: "表达式使用 RE2 语法，以 (?i) 开头可忽略大小写。" },
      { en: "Matching takes time in proportion to the response, whatever the pattern, so a pattern cannot hold up checks; backreferences and lookarounds are refused when the monitor is saved.", zh: "匹配耗时只与响应长度成正比，与表达式写法无关，因此表达式不会拖慢检测；包含反向引用或环视的表达式在保存时会被拒绝。" },
      { en: "In the API, set keywordMode to matches or not_matches.", zh: "通过 API 设置时，将 keywordMode 设为 matches 或 not_matches。" },
    ],
    upgrade: { en: "Regional probes need updating before a monitor with a keyword pattern can run from them; until then that region reports that an upgrade is required.", zh: "自建的区域探针需要更新后才能执行使用正则关键词的监控；在此之前，该区域会提示需要升级探针。" },
    link: { href: "/docs/api", label: { en: "Read the API docs", zh: "阅读 API 文档" } },
  },
  {
    id: "status-lists", date: "2026-11-15", edition: "community",
    title: { en: "Accept a list of HTTP statuses", zh: "HTTP 状态码支持列表和范围" },
    summary: { en: "An HTTP monitor can count several statuses as healthy, written as codes, ranges and classes, with exclusions.", zh: "HTTP 监控可以把多个状态码视为正常，写法支持单个状态码、范围和类别，也可以排除特定状态码。" },
    points: [
      { en: "Choose “Custom list or range” under Expected status and enter something like 200-299,401 or 2xx,3xx.", zh: "在“期望状态码”中选择“自定义列表或范围”，填写 200-299,401 或 2xx,3xx 这样的内容。" },
      { en: "Prefix ! to leave a status out, as in 200-499,!404; a list of exclusions alone, such as !5xx, accepts every other status.", zh: "在前面加 ! 可以排除某个状态码，例如 200-499,!404；只写排除项（如 !5xx）时，其余状态码都算正常。" },
      { en: "When the list accepts a redirect status, the redirect itself is checked and its destination is not fetched; you can still require where it points.", zh: "列表包含跳转状态码时，检测的是跳转本身，不会再请求跳转后的页面；仍然可以要求跳转指向特定地址。" },
      { en: "The API takes the same list as acceptedStatuses, and imports from Uptime Kuma keep their accepted status codes.", zh: "API 用 acceptedStatuses 字段接收同样的列表，从 Uptime Kuma 导入时也会保留其接受的状态码。" },
    ],
    upgrade: { en: "Regional probes need updating before a monitor with a status list can run from them; until then that region reports that an upgrade is required.", zh: "自建的区域探针需要更新后才能执行带状态码列表的监控；在此之前，该区域会提示需要升级探针。" },
    link: { href: "/docs/api", label: { en: "Read the API docs", zh: "阅读 API 文档" } },
  },
  {
    id: "webhook-options",
    date: "2026-11-15",
    edition: "community",
    title: { en: "Shape webhook requests", zh: "自定义 Webhook 请求" },
    summary: {
      en: "A webhook channel can now match what the receiving service expects instead of needing a translator in between.",
      zh: "Webhook 渠道现在可以直接按接收方要求的格式发送，不必再在中间加一层转换。",
    },
    points: [
      { en: "Choose POST, PUT or PATCH and add up to 10 headers, such as an API key; header values are hidden from members who are not owners or admins.", zh: "可选 POST、PUT 或 PATCH，并添加最多 10 个请求头（如 API 密钥）；请求头的值只对所有者和管理员可见。" },
      { en: "Pick which alerts the channel gets: down, recovered, escalated, or any mix of them.", zh: "可以选择渠道接收哪些告警：故障、恢复、升级，或任意组合。" },
      { en: "Write your own body in JSON, form, XML or plain text with placeholders such as {{monitor.name}} and {{incident.url}}; values are escaped for the format, and a misspelled placeholder or a template that would not produce valid JSON is refused when you save it.", zh: "可以用 JSON、表单、XML 或纯文本，配合 {{monitor.name}}、{{incident.url}} 等占位符自定义请求体；填入的值会按格式转义，拼错的占位符或生成的内容不是合法 JSON 的模板在保存时就会被拒绝。" },
      { en: "The standard payload now carries the message id in its body as well, the same value as the webhook-id header.", zh: "标准 JSON 中也加入了消息 id，与 webhook-id 请求头的值相同。" },
    ],
    link: { href: "/docs/api#webhook-options", label: { en: "Read the webhook options", zh: "查看 Webhook 选项" } },
  },
  {
    id: "signed-webhooks", date: "2026-11-15", edition: "community",
    title: { en: "Signed webhook alerts", zh: "Webhook 告警支持签名" },
    summary: { en: "Webhook channels now sign every request, so your receiver can check that an alert really came from OpenUptime.", zh: "Webhook 渠道现在会为每个请求签名，接收端可以确认告警确实来自 OpenUptime。" },
    points: [
      { en: "Each request carries webhook-id, webhook-timestamp and webhook-signature headers in the Standard Webhooks format, so existing libraries can verify it.", zh: "每个请求都带有 Standard Webhooks 格式的 webhook-id、webhook-timestamp 和 webhook-signature 请求头，可直接用现成的库校验。" },
      { en: "A retried delivery keeps its webhook-id, so a receiver can drop duplicates.", zh: "重试的投递沿用同一个 webhook-id，接收端可以据此去重。" },
      { en: "A signing secret is created with each new webhook channel; owners and admins can copy or rotate it from the channel's settings.", zh: "新建 Webhook 渠道时会自动生成签名密钥，所有者和管理员可以在渠道设置中复制或轮换。" },
      { en: "Webhook channels created earlier stay unsigned until you generate a secret for them.", zh: "此前创建的 Webhook 渠道在生成密钥之前仍不带签名。" },
    ],
    link: { href: "/docs/api#webhook-signatures", label: { en: "Read how to verify signatures", zh: "了解如何校验签名" } },
  },
  {
    id: "status-page-iframe", date: "2026-11-13", edition: "community",
    title: { en: "Embed a status page in an iframe", zh: "用 iframe 嵌入状态页" },
    summary: { en: "Add ?embed=1 to a status page address to get a compact layout you can place inside your own site.", zh: "在状态页地址后加上 ?embed=1，即可得到适合放进自己网站的精简布局。" },
    points: [
      { en: "The embedded layout shows the overall state, open incidents, maintenance and the component bars, and links to the full page.", zh: "嵌入布局显示整体状态、进行中的事件、维护和各组件的状态条，并带有指向完整页面的链接。" },
      { en: "The Embed card in the status page settings now has a ready-to-copy iframe snippet.", zh: "状态页设置中的“嵌入”卡片新增了可直接复制的 iframe 代码。" },
    ],
    link: { href: "/docs/embed", label: { en: "Read the embed docs", zh: "阅读嵌入文档" } },
  },
  {
    id: "bark-apprise-alerts", date: "2026-11-13", edition: "community",
    title: { en: "Bark and Apprise alert channels", zh: "新增 Bark 和 Apprise 告警渠道" },
    summary: { en: "Send alerts to an iPhone through Bark, or to any of the 100+ services your own Apprise API server supports.", zh: "通过 Bark 把告警推送到 iPhone，或转发到你自己的 Apprise API 服务，由它投递到 100 多种服务。" },
    points: [
      { en: "A Bark channel needs the device key from the Bark app; outages are sent as time-sensitive notifications, and a self-hosted Bark server can be used instead of the public one.", zh: "Bark 渠道只需 Bark 应用中的设备 Key；故障告警会以“时效性”通知发送，也可改用自建的 Bark 服务器。" },
      { en: "An Apprise channel posts to the saved configuration on your Apprise API server, with optional tags and an access token; recoveries are sent as success and outages as failure.", zh: "Apprise 渠道会向你的 Apprise API 服务上已保存的配置发送告警，可选标签和访问令牌；恢复以“成功”、故障以“失败”类型发送。" },
      { en: "Both follow the same rules as other alert channels: private addresses are refused by default, redirects are not followed, and keys and tokens are hidden from members who are not admins.", zh: "两者与其他告警渠道规则一致：默认拒绝私有地址，不跟随重定向，非管理员成员看不到密钥和令牌。" },
    ],
    link: { href: "/docs/api", label: { en: "Read the API reference", zh: "查看 API 文档" } },
  },
  {
    id: "matching-alert-status-icons", date: "2026-11-12", edition: "community",
    title: { en: "Matching alert status icons", zh: "统一告警状态图标" },
    summary: { en: "Recovery alerts now start with a green dot, matching the red and yellow ones.", zh: "恢复通知改为以绿色圆点开头，与红色、黄色圆点成为一套。" },
    points: [
      { en: "Email subjects and chat messages use 🔴 for down, 🟡 for slow and 🟢 for recovered.", zh: "邮件标题和聊天消息中，🔴 表示宕机，🟡 表示变慢，🟢 表示已恢复。" },
    ],
  },
  {
    id: "outbound-proxy", date: "2026-11-03", edition: "community",
    title: { en: "Run checks through a proxy", zh: "通过代理发起检测" },
    summary: { en: "Self-hosted servers and probes that may only reach the internet through a proxy can now send their checks through it with OUTBOUND_PROXY.", zh: "只能通过代理访问外网的自托管服务器和探针，现在可以用 OUTBOUND_PROXY 让检测经由代理发出。" },
    points: [
      { en: "HTTP, MCP and blockchain checks, domain expiry lookups, alert webhooks and the offline self-check go through the proxy; TCP, DNS, database and WebSocket checks still connect directly.", zh: "HTTP、MCP 和区块链检测、域名到期查询、告警 Webhook 以及断网自检都会经过代理；TCP、DNS、数据库和 WebSocket 检测仍直接连接。" },
      { en: "Private targets stay refused behind the proxy: each request is tunnelled to the address that was already checked, not to a name the proxy looks up itself.", zh: "使用代理后私有地址仍会被拒绝：每个请求都通过隧道连到已经校验过的地址，而不是交给代理自己解析域名。" },
      { en: "The proxy may ask for a user name and password, given in the URL.", zh: "代理需要认证时，可以在地址中写上用户名和密码。" },
    ],
    link: { href: "/docs/self-host", label: { en: "Read the self-hosting docs", zh: "阅读自托管文档" } },
  },
  {
    id: "chat-alert-incident-link", date: "2026-11-03", edition: "community",
    title: { en: "Incident links in chat alerts", zh: "聊天告警附带事件链接" },
    summary: { en: "Alerts sent to Slack, Discord, Microsoft Teams, Telegram, Lark and ntfy now end with a link to the incident.", zh: "发送到 Slack、Discord、Microsoft Teams、Telegram、飞书和 ntfy 的告警末尾现在附带事件链接。" },
    points: [
      { en: "Open the incident to acknowledge it or read its timeline in one tap, as the email alert already allowed.", zh: "点一下即可打开事件进行确认或查看时间线，和邮件告警一样方便。" },
      { en: "Self-hosted installs add the link when the web address is configured.", zh: "自托管部署在配置了网页地址后才会附带该链接。" },
    ],
  },
  {
    id: "redirect-cookies", date: "2026-11-03", edition: "community",
    title: { en: "Cookies kept across redirects", zh: "跳转时保留 Cookie" },
    summary: { en: "HTTP checks now send back cookies a site sets while redirecting, so sign-in and consent redirects no longer loop or fail.", zh: "HTTP 检测现在会在跳转过程中带上网站设置的 Cookie，登录或同意页的跳转不再循环或失败。" },
    points: [
      { en: "A cookie is only sent back to the host that set it, and a Secure cookie only over HTTPS.", zh: "Cookie 只会发回设置它的主机，带 Secure 标记的 Cookie 只通过 HTTPS 发送。" },
      { en: "A Cookie header set on the monitor is still sent on every request.", zh: "监控上设置的 Cookie 请求头仍会随每个请求发送。" },
    ],
    upgrade: { en: "Update your regional probes for checks from those regions to keep cookies too.", zh: "请升级区域探针，这些区域的检测才会同样保留 Cookie。" },
  },
  {
    id: "deleted-monitor-incidents", date: "2026-11-03", edition: "community",
    title: { en: "Deleting a monitor closes its incident", zh: "删除监控时关闭其事件" },
    summary: { en: "An incident left open by a monitor you delete is now resolved, and no longer appears on status pages as a project-wide incident.", zh: "删除监控后，它留下的未结束事件会被标记为已解决，也不会再作为整个项目的事件出现在状态页上。" },
    points: [
      { en: "Before, the incident lost its monitor but stayed open, so the status page showed it as an outage of the whole page.", zh: "此前，事件在监控删除后失去了关联，却仍处于未结束状态，状态页会把它当成整个页面的故障显示。" },
      { en: "Incidents you declared by hand for the whole project still show as before.", zh: "手动为整个项目创建的事件仍照常显示。" },
      { en: "Updates to such an incident no longer go to status page subscribers.", zh: "这类事件的后续更新不再发送给状态页订阅者。" },
    ],
  },
  {
    id: "monitor-list-sort-and-clock", date: "2026-11-03", edition: "community",
    title: { en: "Sort monitors and pick a clock", zh: "监控排序与时间格式" },
    summary: { en: "Sort the monitor list by any column, and choose whether times use a 12- or 24-hour clock.", zh: "监控列表可以按任意列排序，时间也可以选择 12 小时制或 24 小时制显示。" },
    points: [
      { en: "Click a column header to sort by name, status, uptime, latency or last check; click again to reverse it, a third time to go back to the default order. The browser remembers your choice.", zh: "点击列标题即可按名称、状态、可用率、延迟或最近检测时间排序；再次点击反向排序，第三次恢复默认顺序。浏览器会记住你的选择。" },
      { en: "Monitors that have no checks yet stay at the end of the list in either direction.", zh: "尚未检测过的监控无论升序还是降序都排在最后。" },
      { en: "The time format is set under Account; times are shown in the browser's time zone, and incident times keep their UTC label.", zh: "时间格式可在“账号”中设置；时间按浏览器所在时区显示，事件时间仍标注为 UTC。" },
      { en: "Uptime in the monitor list and in each region's figures is shown with two decimals.", zh: "监控列表和各区域数据中的可用率显示到小数点后两位。" },
    ],
  },
  {
    id: "status-page-day-incidents", date: "2026-11-03", edition: "community",
    title: { en: "See a day's incidents on the status page", zh: "在状态页查看某天的事件" },
    summary: { en: "Visitors can click a day on a component's uptime bar to see the incidents that were open that day.", zh: "访客点击组件可用率条上的某一天，即可看到当天发生的事件。" },
    points: [
      { en: "The list shows the incidents of that component and those affecting the whole page, with their status and times.", zh: "列表会显示该组件的事件以及影响整个页面的事件，并附带状态和时间。" },
      { en: "Days can be opened with the keyboard as well as the mouse.", zh: "也可以用键盘打开某一天的事件。" },
      { en: "The same list is available from the public API for any of the last 92 days.", zh: "公开 API 也提供同样的列表，可查询最近 92 天中的任意一天。" },
    ],
    link: { href: "/docs/api", label: { en: "Read the API reference", zh: "查看 API 文档" } },
  },
  {
    id: "status-page-uptime-range", date: "2026-11-03", edition: "community",
    title: { en: "Choose the status page's time range", zh: "选择状态页的时间范围" },
    summary: { en: "Visitors can switch a status page between the last 7, 30 and 90 days.", zh: "访客可以在最近 7 天、30 天和 90 天之间切换状态页的显示范围。" },
    points: [
      { en: "The uptime bars, the uptime figures and the overall ring follow the chosen range, and the choice is kept in the address so it can be shared.", zh: "可用率条、可用率数值和总体环形图都会随所选范围变化，所选范围保存在网址中，方便分享。" },
      { en: "Uptime is shown with two decimals.", zh: "可用率显示到小数点后两位。" },
      { en: "While a page has less than four days of history it keeps its hourly view and the range picker is hidden.", zh: "页面历史不足四天时仍按小时显示，此时不显示范围选择。" },
    ],
  },
  {
    id: "status-page-custom-css", date: "2026-11-03", edition: "community",
    title: { en: "Custom CSS for status pages", zh: "状态页自定义 CSS" },
    summary: { en: "Add your own stylesheet to a status page to match it to your brand.", zh: "为状态页添加自己的样式表，使其与品牌风格一致。" },
    points: [
      { en: "Write up to 20,000 characters of CSS in the status page settings; it is applied to the public page.", zh: "可在状态页设置中填写最多 20,000 个字符的 CSS，它会应用到公开页面。" },
      { en: "To keep visitors' requests private, the stylesheet cannot load images, fonts or other files, so url(), @import and @font-face are refused with an explanation.", zh: "为保护访客隐私，样式表不能加载图片、字体或其他文件，因此 url()、@import 和 @font-face 会被拒绝并给出原因。" },
    ],
    link: { href: "/docs/api", label: { en: "Read the API reference", zh: "查看 API 文档" } },
  },
  {
    id: "json-assertions", date: "2026-11-03", edition: "community",
    title: { en: "Check values in JSON responses", zh: "校验 JSON 响应中的值" },
    summary: { en: "An HTTP monitor can now read fields from a JSON response and fail when they are not what you expect.", zh: "HTTP 监控现在可以读取 JSON 响应中的字段，值不符合预期时判定为失败。" },
    points: [
      { en: "Add up to 10 assertions, each a path such as $.data.items[0].status with a comparison: equals, does not equal, contains, exists, does not exist, greater than or less than.", zh: "最多可添加 10 条断言，每条由路径（如 $.data.items[0].status）和比较方式组成：等于、不等于、包含、存在、不存在、大于或小于。" },
      { en: "A number, true, false or null in the response is compared by value, so 200 also matches 200.0.", zh: "响应中的数字、true、false 和 null 按值比较，例如 200 也能匹配 200.0。" },
      { en: "A failed check names the path, the expected value and what the response held.", zh: "检测失败时会写明路径、期望值以及响应中的实际值。" },
    ],
    upgrade: { en: "Update your regional probes before monitors with assertions run from them; until then those regions report that an upgrade is needed instead of passing.", zh: "请先升级区域探针，带断言的监控才能从这些区域检测；升级前这些区域会提示需要升级，而不会误判为通过。" },
    link: { href: "/docs/api", label: { en: "Read the API reference", zh: "查看 API 文档" } },
  },
  {
    id: "bulk-monitor-actions", date: "2026-11-03", edition: "community",
    title: { en: "Act on several monitors at once", zh: "批量操作监控" },
    summary: { en: "Tick monitors in the list to pause, resume, delete them or change their alert channels in one step.", zh: "在监控列表里勾选多个监控，一次完成暂停、恢复、删除或调整告警渠道。" },
    points: [
      { en: "Each row has a checkbox, and the header box selects every monitor the current filter shows.", zh: "每一行都有复选框，表头的复选框会选中当前筛选结果中的全部监控。" },
      { en: "Adding or removing an alert channel leaves each monitor's other channels as they were.", zh: "添加或移除告警渠道时，各监控原有的其他渠道保持不变。" },
      { en: "Monitors that could not be changed are reported with the reason, while the rest are still applied.", zh: "无法处理的监控会单独列出原因，其余监控照常生效。" },
      { en: "The API offers the same through POST /monitors/bulk, for up to 200 monitors per request.", zh: "API 也提供同样的能力：POST /monitors/bulk，每次最多 200 个监控。" },
    ],
    link: { href: "/docs/api", label: { en: "Read the API reference", zh: "查看 API 文档" } },
  },
  {
    id: "monitor-page-spacing", date: "2026-11-02", edition: "community",
    title: { en: "Spacing on the monitor page", zh: "监控详情页间距" },
    summary: { en: "The time coverage report and the MCP history no longer touch the cards below them.", zh: "时间覆盖报告和 MCP 历史卡片不再与下方卡片贴在一起。" },
    points: [
      { en: "A monitor's page now leaves the same gap below these cards as between its other sections.", zh: "监控详情页中，这两张卡片下方现在留出与其他区块相同的间距。" },
    ],
  },
  {
    id: "stuck-transactions-ended", date: "2026-11-02", edition: "community",
    title: { en: "Monitors no longer stall on stuck sessions", zh: "监控不再被卡住的会话拖停" },
    summary: { en: "A worker that stops in the middle of writing a result no longer keeps its monitors from being checked.", zh: "Worker 在写入检测结果的中途停止后，不会再让相关监控一直无法检测。" },
    points: [
      { en: "When a worker stopped mid-transaction, its database connection could stay open and keep the monitor's rows locked, so the scheduler skipped those monitors until someone ended the session.", zh: "以前 Worker 在事务中途停止时，数据库连接可能一直不断开、持续锁住监控的数据行，调度器会一直跳过这些监控，直到有人手动结束该会话。" },
      { en: "Every five minutes the scheduler now ends the app's own database sessions whose transaction has been open for more than five minutes.", zh: "现在调度器每五分钟结束一次本应用自己的、事务已开启超过五分钟的数据库会话。" },
      { en: "It also logs an error when unpaused monitors are more than ten minutes overdue, so a stalled schedule shows up in the logs.", zh: "如果有未暂停的监控超时十分钟以上仍未检测，调度器也会记录一条错误日志，调度停滞能在日志中看到。" },
    ],
  },
  {
    id: "lighter-api-on-workers", date: "2026-11-02", edition: "community",
    title: { en: "Less work per request and check", zh: "请求和检测的开销更小" },
    summary: { en: "The API does less per request, per check and per scheduler run, which matters most on the Cloudflare Workers Free plan.", zh: "API 处理每个请求、每次检测和每次调度时的工作量都减少了，这对 Cloudflare Workers 免费套餐最有帮助。" },
    points: [
      { en: "A heartbeat ping now runs 9 database statements instead of 13, and a scheduled check saves the same four.", zh: "一次心跳上报现在执行 9 条数据库语句，原来是 13 条；每次定时检测同样少 4 条。" },
      { en: "Heartbeat pings, health checks and public status pages no longer load the sign-in library.", zh: "心跳上报、健康检查和公开状态页不再加载登录相关的库。" },
      { en: "A scheduler run with no alerts to send, retry or repeat skips the alert housekeeping queries.", zh: "没有需要发送、重试或重复提醒的告警时，调度器会跳过告警相关的维护查询。" },
      { en: "The Worker bundle is about 720 KB smaller.", zh: "Worker 打包体积减小约 720 KB。" },
    ],
  },
  {
    id: "spread-check-schedule", date: "2026-11-02", edition: "community",
    title: { en: "Checks spread over their interval", zh: "检测分散到整个间隔" },
    summary: { en: "Monitors that share an interval no longer all run in the same minute.", zh: "间隔相同的监控项不再挤在同一分钟内检测。" },
    points: [
      { en: "Each monitor checked less often than once a minute runs at its own fixed offset within the interval, so the work of every scheduler run stays small.", zh: "检测间隔超过一分钟的监控项各自在间隔内的固定时间点运行，每次调度的工作量因此保持较小。" },
      { en: "Existing monitors move to their offset on their next check, which comes at most one interval later, never later than before.", zh: "现有监控项会在下一次检测时移到各自的时间点；下一次检测最多在一个间隔之后，不会比原来更晚。" },
      { en: "Heartbeat deadlines and one-minute monitors keep their timing.", zh: "心跳截止时间和每分钟检测的监控项时间不变。" },
    ],
    link: { href: "/docs/self-host", label: { en: "Read how checks run", zh: "了解检测如何运行" } },
  },
  {
    id: "dns-monitors-on-workers", date: "2026-11-02", edition: "community",
    title: { en: "DNS monitors work on Workers again", zh: "DNS 监控在 Workers 上恢复正常" },
    summary: { en: "DNS checks run by a Cloudflare Workers deployment no longer fail on every lookup.", zh: "Cloudflare Workers 部署执行的 DNS 检测不再每次查询都失败。" },
    points: [
      { en: "Since October 29, a DNS check run on Workers failed before it reached the resolver, so DNS monitors reported down and could alert while the record was fine.", zh: "自 10 月 29 日起，在 Workers 上执行的 DNS 检测还没到达解析器就会失败，导致记录本身正常时 DNS 监控也显示为宕机，并可能发出告警。" },
      { en: "Docker and Node deployments, and checks run by regional probes, were not affected.", zh: "Docker 和 Node 部署，以及由区域探针执行的检测不受影响。" },
    ],
    cloud: { en: "On the hosted service, this affected DNS monitors checked from the Auto region.", zh: "在托管服务上，受影响的是使用「自动」区域检测的 DNS 监控。" },
  },
  {
    id: "blockchain-node-monitors", date: "2026-10-31", edition: "community",
    title: { en: "Blockchain node monitors", zh: "区块链节点监控" },
    summary: { en: "Monitor the health of EVM and Solana RPC nodes.", zh: "监控 EVM 和 Solana RPC 节点的健康状态。" },
    points: [
      { en: "EVM checks report nodes that are still syncing; Solana checks use the node health response.", zh: "EVM 检测会报告仍在同步的节点；Solana 检测使用节点的健康状态响应。" },
      { en: "Add request headers to authenticate with your RPC provider.", zh: "可添加请求头以通过 RPC 服务商的身份验证。" },
    ],
  },
  {
    id: "home-page-redesign", date: "2026-10-31", edition: "community",
    title: { en: "Redesigned home page", zh: "首页改版" },
    summary: { en: "The home page shows how OpenUptime works with pictures of the product instead of long blocks of text.", zh: "首页用产品示意图代替大段文字，直观展示 OpenUptime 的用法。" },
    points: [
      { en: "A sample conversation shows an AI agent creating and pausing a monitor over MCP.", zh: "新增一段示例对话，展示 AI Agent 通过 MCP 创建和暂停监控。" },
      { en: "The full feature list is grouped into tabs, and self-hosting with Docker is mentioned next to Cloudflare.", zh: "完整功能清单按分类放进标签页，自托管部分在 Cloudflare 之外也写明了 Docker。" },
      { en: "Every language and the dark theme carry the new design.", zh: "所有语言版本和深色主题都已使用新设计。" },
      { en: "Links to OpenUptime shared in chats and social posts show a preview image in the new style.", zh: "在聊天和社交平台分享 OpenUptime 链接时，预览图也换成了新风格。" },
    ],
    cloud: { en: "The hosted home page also spells out the free plan at the top: 26,000 checks a month, 3 monitors and no credit card.", zh: "托管版首页顶部还直接写明免费套餐：每月 26,000 次检测、3 个监控，无需信用卡。" },
  },
  {
    id: "mcp-server-monitors", date: "2026-10-31", edition: "community",
    title: { en: "Monitor MCP servers", zh: "MCP 服务监控" },
    summary: { en: "Check that agents can connect, discover required tools and optionally use them.", zh: "检查 Agent 能否连接并发现必需工具，还可选择验证工具调用。" },
    points: [
      { en: "Preview MCP discovery before saving, authenticate with headers or OAuth, and monitor Streamable HTTP or legacy HTTP+SSE across configured probe regions.", zh: "保存前预览 MCP 发现，支持请求头或 OAuth 鉴权，并可通过已配置区域探针检测 Streamable HTTP 或旧版 HTTP+SSE。" },
      { en: "Explicitly enable a tool call with test arguments and result assertions; calls are disabled by default because they can incur charges or write data.", zh: "可显式开启带测试参数和结果断言的工具调用；由于可能产生费用或写入数据，默认关闭。" },
      { en: "Compare input/output schemas, choose drift severity handling and explicitly approve the exact reviewed version.", zh: "比较输入/输出 schema，选择变化处理策略，并显式批准准确的已审阅版本。" },
      { en: "Inspect optional prompt/resource catalogs and historical stage latency, p50/p95 metrics and schema-change timelines.", zh: "可选查看提示词和资源目录，以及历史分阶段耗时、p50/p95 指标和 schema 变化时间线。" },
      { en: "OAuth refresh tokens are write-only: they are never shown, exported or overwritten by an older copy, and client secrets are left out of exports.", zh: "OAuth 刷新令牌只写不读：不会显示、不会导出，也不会被旧副本覆盖；导出同样不含客户端密钥。" },
    ],
    link: { href: "/docs/mcp-monitors", label: { en: "Read the MCP monitor guide", zh: "阅读 MCP 监控指南" } },
  },
  {
    id: "domain-registration-expiry", date: "2026-10-29", edition: "community",
    title: { en: "Domain registration expiry", zh: "域名注册到期检测" },
    summary: { en: "Get a warning before a domain registration runs out.", zh: "域名注册到期前提前收到提醒。" },
    points: [
      { en: "Add a domain monitor and choose a warning window from 1 to 365 days; when the expiry date cannot be read, the monitor shows unknown, never healthy.", zh: "添加域名监控并设置 1 至 365 天的预警窗口；无法获取到期日时显示为未知，不会视为正常。" },
      { en: "Domain checks run between once an hour and once a day, and the expiry date is looked up through RDAP.", zh: "域名检测的间隔为每小时一次至每天一次，到期日通过 RDAP 查询。" },
      { en: "Alerts tell apart an unknown date, an upcoming expiry and a registration that has already expired.", zh: "告警区分日期未知、即将到期和已经过期三种情况。" },
      { en: "Public status pages show unknown registration data separately from service outages.", zh: "公开状态页将未知的注册信息与服务中断分开显示。" },
    ],
    link: { href: "/docs/api", label: { en: "Read the API docs", zh: "阅读 API 文档" } },
  },
  {
    id: "recurring-maintenance", date: "2026-10-29", edition: "community",
    title: { en: "Repeat maintenance windows", zh: "周期维护窗口" },
    summary: { en: "Schedule daily or weekly maintenance in a named time zone with an end date.", zh: "可按指定时区安排每日或每周的维护，并设置截止日期。" },
    points: [
      { en: "A repeating window keeps the same local start time across daylight-saving changes, and each occurrence shows on status pages.", zh: "周期维护的开始时间按当地时间保持不变，会随夏令时调整，每次维护都会显示在状态页上。" },
      { en: "Skip one occurrence, end an active window early, or cancel the rest of a series without losing finished windows.", zh: "可跳过单次维护、提前结束正在进行的窗口，或取消系列的其余部分，已完成的窗口会保留。" },
      { en: "The same actions are available through the API and MCP tools.", zh: "API 和 MCP 工具也提供同样的操作。" },
    ],
    link: { href: "/docs/api", label: { en: "Read the maintenance API docs", zh: "阅读维护 API 文档" } },
  },
  {
    id: "monitor-time-coverage", date: "2026-10-29", edition: "community",
    title: { en: "Monitor time coverage", zh: "监控时间覆盖报告" },
    summary: { en: "See how much of the last 7 or 30 days a monitor was up, down, degraded, paused or unknown.", zh: "查看监控项在过去 7 天或 30 天内处于正常、故障、缓慢、暂停或未知状态的时长。" },
    points: [
      { en: "Time with no fresh check result counts as unknown and is never shown as healthy.", zh: "没有有效检测结果的时间计为未知，不会显示为正常。" },
      { en: "Open the report from a monitor's page, read it through the API or MCP, or export it as JSON.", zh: "可在监控项页面查看报告，也可通过 API 或 MCP 读取，或导出为 JSON。" },
      { en: "History from before this update stays unknown.", zh: "此次更新之前的历史保持为未知。" },
      { en: "Maintenance time is included, and the report estimates coverage from check results rather than exact outage length or an SLA.", zh: "统计包含维护时间；报告根据检测结果推断覆盖时长，不是精确的停机时长或 SLA。" },
    ],
    link: { href: "/docs/api", label: { en: "Read the API docs", zh: "阅读 API 文档" } },
  },
  {
    id: "monitor-import-preview", date: "2026-10-29", edition: "community",
    title: { en: "Preview monitor imports", zh: "监控项导入预览" },
    summary: { en: "Review import warnings and duplicates before creating monitors.", zh: "创建监控项前，先查看导入警告和重复项。" },
    points: [
      { en: "Preview validates records and plan capacity without creating monitors or sending alerts, and shows per-record outcomes in the dashboard, REST API or MCP, including unsupported fields and region adjustments.", zh: "预览会验证记录和套餐容量，不创建监控项，也不发送告警；可在控制台、REST API 或 MCP 中查看逐条结果，包括不支持的字段和区域调整。" },
      { en: "Stable source IDs ignore surrounding whitespace and make repeated and concurrent imports safe; existing monitors are skipped rather than overwritten.", zh: "稳定的来源 ID 忽略首尾空白，可避免重复或并发导入产生重复记录，已有监控项会跳过，不会覆盖。" },
      { en: "Records with masked headers, or with an unsupported body or authentication field (such as basic_auth_user or oauth_token), are now skipped instead of being imported without their credentials.", zh: "带有已遮蔽请求头、或不支持的请求体和认证字段（如 basic_auth_user、oauth_token）的记录现在会被跳过，不会在丢失凭据的情况下导入。" },
      { en: "A skipped duplicate shows the monitor that already holds its source ID, with a warning if its name or target differs; the preview names the destination project.", zh: "被跳过的重复记录会显示已占用该来源 ID 的监控项，名称或目标不同时给出提示；预览中会显示目标项目名称。" },
      { en: "Importing past your plan's active monitor limit is refused with the same error fields as creating one monitor, and the batch detail under capacity.", zh: "导入超出套餐的活跃监控项上限时，返回的错误字段与创建单个监控项时相同，批量详情放在 capacity 中。" },
    ],
    link: { href: "/docs/api#monitors", label: { en: "Read the import API docs", zh: "阅读导入 API 文档" } },
  },
  { id: "ntfy-alerts", date: "2026-10-29", edition: "community",
    title: { en: "ntfy alerts", zh: "ntfy 告警" },
    summary: { en: "Publish monitor alerts to ntfy.sh or your own ntfy server.", zh: "将监控告警发布到 ntfy.sh 或自己的 ntfy 服务器。" },
    points: [
      { en: "Configure a topic, optional access token and priority, then send a test message.", zh: "配置主题、可选访问令牌和优先级，并发送测试消息。" },
      { en: "Incident notifications use delivery history and retries; long messages are shortened without becoming attachments.", zh: "事件通知沿用投递记录与重试；长消息会截短，不会变成附件。" },
      { en: "The topic is masked like a secret, a token is only sent to https servers, and clearing the token field removes it.", zh: "主题会像密钥一样被遮蔽，令牌只会发送到 https 服务器，清空令牌输入框即可移除令牌。" },
    ],
    link: { href: "/docs/api", label: { en: "Read the channels API docs", zh: "阅读告警渠道 API 文档" } },
  },
  {
    id: "recovery-threshold", date: "2026-10-29", edition: "community",
    title: { en: "Wait for stable recovery", zh: "确认稳定恢复后再通知" },
    summary: { en: "Require several consecutive successes before an outage is marked as recovered.", zh: "可要求连续多次成功后才结束宕机，减少反复恢复通知。" },
    points: [
      { en: "Choose between one and ten successful checks or heartbeat pings before an outage ends; the default stays at one.", zh: "可设置结束宕机前需要一到十次成功检测或心跳，默认仍为一次。" },
      { en: "A failed check starts the count over, and a multi-region check counts as one success, while uptime figures still reflect every individual result.", zh: "检测失败会让计数重新开始，多区域检测只算一次成功，可用率仍按每次实际结果计算。" },
      { en: "Every heartbeat ping counts, even several arriving close together.", zh: "每次心跳都会计数，即使几次心跳间隔很短。" },
      { en: "Running a check by hand on a paused monitor no longer changes its status, and saving a running monitor as not paused keeps its status and progress.", zh: "对已暂停的监控手动检测不再改变其状态；把正在运行的监控保存为未暂停也不会重置状态和恢复进度。" },
    ],
    link: { href: "/docs/api#monitors", label: { en: "Read about the recovery threshold", zh: "阅读恢复阈值说明" } },
  },
  {
    id: "http-request-bodies", date: "2026-10-29", edition: "community",
    title: { en: "HTTP request bodies", zh: "HTTP 请求体" },
    summary: { en: "Monitor API endpoints with custom request bodies and additional HTTP methods.", zh: "通过自定义请求体和更多 HTTP 方法检测 API 接口。" },
    points: [
      { en: "Send up to 16 KiB of UTF-8 text with POST, PUT, PATCH, DELETE or OPTIONS; the form counts bytes and the runtime calculates Content-Length.", zh: "使用 POST、PUT、PATCH、DELETE 或 OPTIONS 发送最多 16 KiB 的 UTF-8 文本；表单按字节计数，运行时计算 Content-Length。" },
      { en: "Request bodies are masked for members and viewers. A redirect to another origin never carries your custom headers, and one that would resend the body there is refused.", zh: "成员和访客只能查看请求体掩码。重定向到其他源时不会携带自定义请求头，会重新发送请求体的跨源重定向会被拒绝。" },
      { en: "Upgrade remote probes before using request bodies; incompatible probes are reported as unavailable.", zh: "使用请求体前请升级远程探针；不兼容的探针会被标记为不可用。" },
      { en: "The account data export now includes request bodies for workspaces you own or administer.", zh: "账号数据导出现在会包含你拥有或管理的工作区中的请求体。" },
    ],
    link: { href: "/docs/api", label: { en: "Read the monitor API docs", zh: "阅读监控 API 文档" } },
  },
  {
    id: "teams-alerts", date: "2026-10-29", edition: "community",
    title: { en: "Microsoft Teams alerts", zh: "Microsoft Teams 告警" },
    summary: { en: "Send monitor alerts through a Teams Workflow webhook.", zh: "通过 Teams 工作流 Webhook 接收监控告警。" },
    points: [
      { en: "Add a channel with a Workflow webhook URL whose authentication is set to “Anyone”, then send a test before connecting monitors.", zh: "添加身份验证设为“任何人”的工作流 Webhook URL，发送测试消息后再关联监控。" },
      { en: "Monitor names and URLs are shown as plain text, so characters such as * _ and [ ] do not change the formatting; messages over 4000 characters are shortened.", zh: "监控名称和网址按纯文本显示，* _ [ ] 等字符不会改变格式；超过 4000 个字符的消息会被截短。" },
      { en: "Outages, recoveries and escalations use the existing delivery history and retries; delivery confirms webhook acceptance, not completion of the workflow.", zh: "故障、恢复和升级通知沿用现有投递记录与重试；投递成功表示 Webhook 已接收，不代表工作流已执行完成。" },
      { en: "If Teams answers 401 or 403, the delivery history says the Workflow must not require sign-in.", zh: "如果 Teams 返回 401 或 403，投递记录会提示该工作流不能要求登录验证。" },
    ],
  },
  {
    id: "discord-alerts",
    date: "2026-10-29",
    edition: "community",
    title: { en: "Discord alerts", zh: "Discord 告警" },
    summary: { en: "Send monitor alerts to a Discord channel using its webhook.", zh: "通过频道 Webhook 将监控告警发送到 Discord。" },
    points: [
      { en: "Add a Discord channel in Alerting and send a test before connecting monitors.", zh: "在告警设置中添加 Discord 渠道，发送测试消息后再关联监控。" },
      { en: "Outages, recoveries and escalations use the existing delivery log and retry handling; message text cannot ping users or roles.", zh: "故障、恢复和升级通知沿用投递记录与重试机制；消息文本不会触发用户或角色提及通知。" },
    ],
  },
  {
    id: "dns-record-assertions", date: "2026-10-29", edition: "community",
    title: { en: "Check DNS record values", zh: "校验 DNS 记录值" },
    summary: { en: "Monitor A, AAAA, CNAME, MX, TXT and NS records with optional value matching.", zh: "支持监控 A、AAAA、CNAME、MX、TXT 和 NS 记录，并可校验期望值。" },
    points: [
      { en: "Require one answer to match an exact value or contain text; unrelated record types no longer count as success.", zh: "可要求至少一条记录完全匹配期望值或包含指定文本；其他类型的记录不再被误判为成功。" },
      { en: "Unicode domain names use IDNA; exact IPv4 values ignore surrounding whitespace and normalize dotted decimal octets.", zh: "Unicode 域名按 IDNA 规范化；IPv4 完全匹配会忽略首尾空白并规范化点分十进制数值。" },
      { en: "Configure DNS checks in the dashboard, API or MCP, and preserve their settings when exporting and importing monitors.", zh: "可通过控制台、API 或 MCP 配置 DNS 检测，导入导出时会保留这些设置。" },
      { en: "Existing DNS monitors now need an address record: a name that only has a CNAME, or no A record at all, now fails, so some monitors may start alerting after you upgrade.", zh: "已有的 DNS 监控现在要求存在地址（A）记录：只有 CNAME 或没有 A 记录的域名会判定为失败，升级后部分监控可能开始告警。" },
    ],
    link: { href: "/docs/api", label: { en: "Read the monitor API docs", zh: "阅读监控 API 文档" } },
  },
  { id: "alert-routing-policy", date: "2026-10-29", edition: "community",
    title: { en: "Alert routing policy hook", zh: "告警路由策略扩展" },
    summary: { en: "Custom deployments can select which eligible channels receive an incident notification.", zh: "定制部署可以从符合条件的渠道中选择事件通知接收方。" },
    points: [
      { en: "Policies run before sending, record skipped channels, and retry unavailable decisions without changing the original routing time.", zh: "策略在发送前执行，记录跳过的渠道；策略暂不可用时会重试，并保留原路由时间。" },
      { en: "Only an explicit boolean approval permits sending; malformed policy results are denied.", zh: "只有明确的布尔值 true 才允许发送，策略返回格式错误时拒绝发送。" },
      { en: "While a policy is unavailable, alerts keep waiting for a decision instead of failing after three tries.", zh: "策略暂不可用期间，告警会持续等待决定，不再三次尝试后直接失败。" },
      { en: "The default routing is unchanged; the hook does not add on-call schedules or rotation management.", zh: "默认路由保持原样；扩展接口不包含值班排班或轮换管理。" },
    ],
  },
  { id: "status-delivery-policy", date: "2026-10-29", edition: "community",
    title: { en: "Status delivery policy hooks", zh: "状态页分发策略扩展" },
    summary: { en: "Custom deployments can apply one access policy to status pages, feeds and subscriber notifications.", zh: "定制部署可以为状态页、订阅源和订阅通知设置统一的访问策略。" },
    points: [
      { en: "Policy-enabled status responses bypass shared caches, and server-rendered pages preserve visitor cookies and private caching rules.", zh: "启用策略的状态页响应绕过共享缓存，服务端渲染会保留访客 Cookie 并遵循私有缓存规则。" },
      { en: "Subscriber policies require explicit approval, run with bounded concurrency, and record denials or sanitized failures in alert history.", zh: "订阅策略仅接受明确授权，限制并发执行数量，并在告警历史记录拒绝或脱敏后的失败。" },
      { en: "Default Community pages remain public; these hooks do not add membership, invitations or a private-page UI.", zh: "Community 默认状态页仍公开；扩展接口不包含成员管理、邀请或私有页面界面。" },
    ],
  },
  {
    id: "edition-request-middleware", date: "2026-10-29", edition: "community",
    title: { en: "Edition request extensions", zh: "版本请求扩展" },
    summary: { en: "Custom editions can wrap existing API requests through a supported middleware hook.", zh: "自定义版本可以通过受支持的中间件接口扩展现有 API 请求处理。" },
    points: [
      { en: "The hook surrounds public, authentication and authenticated routes, including internal REST calls made by MCP tools.", zh: "接口覆盖公开、认证及已登录路由，也包括 MCP 工具发起的内部 REST 请求。" },
      { en: "Authenticated requests expose verified session, API-key or OAuth attribution without exposing credentials.", zh: "已认证请求提供经验证的会话、API key 或 OAuth 归因信息，不暴露凭据值。" },
      { en: "Extensions can await the result while the request database remains open; Community behavior stays unchanged without an extension.", zh: "扩展可以在请求数据库关闭前等待处理结果；不配置扩展时，Community 行为保持不变。" },
    ],
  },
  {
    id: "migration-history-validation", date: "2026-10-29", edition: "community",
    title: { en: "Validate migration history", zh: "校验数据库迁移历史" },
    summary: { en: "Migrations stop with an error when a build does not match the database history.", zh: "部署版本与数据库迁移历史不一致时，迁移会明确报错并停止。" },
    points: [
      { en: "Out-of-order or changed migrations are no longer silently skipped; both migration entry points serialize concurrent runs.", zh: "乱序或被修改的迁移不会再被静默跳过，两种迁移入口均串行处理并发运行。" },
      { en: "Run the migration with --check to validate a database against this version without changing it.", zh: "迁移命令加上 --check 可以只读校验数据库与当前版本是否一致，不会修改数据库。" },
    ],
    link: { href: "/docs/self-host", label: { en: "Read the self-hosting docs", zh: "阅读自托管文档" } },
  },
  {
    id: "loading-placeholders",
    date: "2026-10-29",
    edition: "community",
    title: { en: "Loading placeholders on lists", zh: "列表加载占位" },
    summary: { en: "The Monitors and Incidents pages now show placeholders while data loads instead of briefly looking empty.", zh: "监控和事件页面在加载数据时显示占位，不再先显示成空列表。" },
    points: [
      { en: "On a slow connection you no longer see “0” counts or an empty list before the real data arrives.", zh: "网络较慢时，不会再先看到“0”的计数或空列表，再等真实数据出现。" },
    ],
  },
  {
    id: "websocket-monitors",
    date: "2026-10-28",
    edition: "community",
    title: { en: "WebSocket monitors", zh: "WebSocket 监控" },
    summary: { en: "Monitor a ws:// or wss:// endpoint: the handshake is the check, and a message and its reply can be checked too.", zh: "可以监控 ws:// 或 wss:// 端点：以握手是否成功为准，也可以发送消息并校验回复。" },
    points: [
      { en: "A WebSocket monitor is up when the server completes the handshake; a refused upgrade, a redirect or a wrong accept header marks it down.", zh: "服务器完成握手即判定为正常；拒绝升级、返回重定向或 Accept 头不正确都会判定为故障。" },
      { en: "Optionally send a text message once connected; a reply must then arrive within the timeout.", zh: "可选：连接后发送一条文本消息，回复必须在超时时间内到达。" },
      { en: "Check the reply, or the first message the server sends, for a keyword that must or must not appear.", zh: "可以在回复（或服务器主动发来的第一条消息）中检查某个关键词必须出现或不得出现。" },
      { en: "Headers such as Authorization are sent with the handshake, and WebSocket monitors can be checked from several regions.", zh: "Authorization 等请求头会随握手一起发送，WebSocket 监控也支持多区域检测。" },
      { en: "Self-hosted probes need updating before they can run WebSocket checks.", zh: "自托管的探针需要更新后才能执行 WebSocket 检测。" },
    ],
    link: { href: "/docs/websocket", label: { en: "Read the WebSocket monitor docs", zh: "阅读 WebSocket 监控文档" } },
  },
  {
    id: "status-page-site-logo",
    date: "2026-10-24",
    edition: "community",
    title: { en: "Status page header and phone layout", zh: "状态页页头与手机布局" },
    summary: { en: "A status page shows your website's icon in the header, and the phone layout reads in a better order.", zh: "状态页页头显示你网站的图标，手机上的排布顺序也更合理。" },
    points: [
      { en: "The icon replaces the OpenUptime mark; without a website link the page looks as before.", zh: "该图标会替换 OpenUptime 的标志；没有设置网站链接的页面保持原样。" },
      { en: "On phones, the components and incidents come first and the subscribe box follows them.", zh: "手机上先显示组件和事件，订阅框排在它们后面。" },
    ],
  },
  {
    id: "monitor-list-interval",
    date: "2026-10-24",
    edition: "community",
    title: { en: "Check interval in the monitor list", zh: "监控列表显示并修改检测间隔" },
    summary: { en: "Each monitor in the list shows how often it is checked.", zh: "监控列表里的每个监控都会显示检测频率。" },
    points: [
      { en: "A small tag such as 1m or 5m sits next to the monitor type, so you no longer open a monitor to see its interval.", zh: "监控类型旁边新增 1m、5m 之类的小标签，不必点进监控就能看到检测间隔。" },
      { en: "Click the tag to pick 1, 5 or 15 minutes, then confirm to save it without opening the monitor.", zh: "点击标签可选择 1、5 或 15 分钟，确认后即保存，无需打开监控。" },
    ],
  },
  {
    id: "incident-list-long-notes",
    date: "2026-10-24",
    edition: "community",
    title: { en: "Incident list keeps its layout", zh: "事件列表排版修复" },
    summary: { en: "Long incident notes no longer run over the other columns.", zh: "过长的事件说明不再压到其他列上。" },
    points: [
      { en: "Titles and notes in the incident list are cut off with an ellipsis; the full note shows on hover.", zh: "事件列表里过长的标题和说明会以省略号截断，悬停可查看完整说明。" },
    ],
  },
  {
    id: "status-page-subscribe-form-tidy",
    date: "2026-10-23",
    edition: "community",
    title: { en: "Cleaner subscribe form", zh: "订阅表单更整洁" },
    summary: { en: "The component picker on a status page's subscribe form reads like the text above it.", zh: "状态页订阅表单里的组件选择，样式与上方说明文字保持一致。" },
    points: [
      { en: "The “Only these components” hint is plain text instead of a label sitting on a box border.", zh: "“仅订阅这些组件”的提示改为普通文字，不再压在边框上。" },
      { en: "The component list is collapsed by default and opens when you click the hint.", zh: "组件列表默认折叠，点击提示后展开。" },
    ],
    cloud: { en: "On a custom status page domain, the RSS, maintenance calendar and llms.txt links no longer return 404.", zh: "在自定义状态页域名上，RSS、维护日历和 llms.txt 链接不再返回 404。" },
  },
  {
    id: "pause-refresh-in-background-tabs",
    date: "2026-10-23",
    edition: "community",
    title: { en: "No refreshing in background tabs", zh: "后台标签页不再刷新" },
    summary: { en: "Pages that refresh themselves now stop while their tab is hidden.", zh: "会自动刷新的页面，在标签页隐藏时不再发起请求。" },
    points: [
      { en: "The monitor list and monitor detail stop polling while the tab is in the background.", zh: "监控列表和监控详情在标签页位于后台时不再轮询。" },
      { en: "When you switch back, the page fetches fresh data once right away.", zh: "切回标签页时，页面会立即抓取一次最新数据。" },
    ],
    cloud: { en: "The custom-domain status on a status page follows the same rule.", zh: "状态页上的自定义域名状态同样遵循这一规则。" },
  },
  {
    id: "heartbeat-manual-check-guard",
    date: "2026-10-23",
    edition: "community",
    title: { en: "Keep heartbeat deadlines intact", zh: "避免心跳手动检测误报" },
    summary: { en: "Heartbeats wait for incoming pings and no longer offer a manual check.", zh: "心跳监控等待任务上报，不再提供手动检测。" },
    points: [{ en: "Manual check requests are refused without changing heartbeat status, history or its deadline.", zh: "手动检测请求会被拒绝，不会改变心跳状态、历史或截止时间。" }],
  },
  {
    id: "deduplicate-delayed-check-runs",
    date: "2026-10-23",
    edition: "community",
    title: { en: "Skip delayed duplicate checks", zh: "跳过延迟重复检测" },
    summary: { en: "A delayed queue retry no longer repeats a check after a newer run has started.", zh: "新一轮检测开始后，旧队列消息的重试不会再重复执行检测。" },
    points: [{ en: "Changing the check interval keeps new runs working while old retries remain suppressed.", zh: "修改检测间隔后，新检测照常运行，旧消息仍会被去重。" }],
    cloud: { en: "Delayed duplicate runs no longer consume extra check credits.", zh: "延迟重复的检测不再额外消耗检测额度。" },
  },
  {
    id: "protected-monitor-request-settings",
    date: "2026-10-23",
    edition: "community",
    title: { en: "Protected monitor request settings", zh: "保护监控请求设置" },
    summary: { en: "Changing request settings while retaining stored headers now requires an owner or admin.", zh: "保留已有请求头时，修改请求设置现在需要所有者或管理员权限。" },
    points: [{ en: "Members can still edit monitoring settings and replace a request with headers they supply themselves.", zh: "成员仍可编辑监控设置，或使用自己提供的请求头替换整个请求。" }],
    link: { href: "/docs/api", label: { en: "Read the API docs", zh: "阅读 API 文档" } },
  },
  {
    id: "workspace-access-revocation",
    date: "2026-10-23",
    edition: "community",
    title: { en: "Workspace access follows membership", zh: "工作区访问权限即时更新" },
    summary: { en: "Removing a member now revokes access through their existing sessions.", zh: "移除成员后，其已有登录会话也会失去工作区访问权限。" },
    points: [{ en: "Workspace permissions are checked against current membership on each request.", zh: "每次访问工作区时都会核对当前成员身份。" }],
  },
  {
    id: "clearer-mcp-tools",
    date: "2026-10-23",
    edition: "community",
    title: { en: "Clearer MCP tool guidance", zh: "更清晰的 MCP 工具说明" },
    summary: { en: "MCP tools explain their inputs, results and effects so agents can choose and call them more reliably.", zh: "MCP 工具补充了参数、返回结果和操作影响说明，帮助智能体正确选择和调用。" },
    points: [
      { en: "Monitor arguments explain units, discovery sources, replacement lists and how to clear optional settings.", zh: "监控参数说明了单位、可选值来源、列表替换和清除可选设置的方式。" },
      { en: "Tool descriptions distinguish configuration edits, pausing, incident updates and public status queries, including their effects on checks and notifications.", zh: "工具说明明确区分配置修改、暂停、事件更新和公开状态查询，并说明对检测与通知的影响。" },
      { en: "Public status tools use get_public_status_page, list_public_status_page_incidents and list_public_status_page_maintenance; old invocation names remain supported.", zh: "公开状态工具改用 get_public_status_page、list_public_status_page_incidents 和 list_public_status_page_maintenance，旧调用名称继续兼容。" },
    ],
    link: { href: "/docs/mcp", label: { en: "Read the MCP docs", zh: "阅读 MCP 文档" } },
  },
  {
    id: "hover-feedback",
    date: "2026-10-23",
    edition: "community",
    title: { en: "Hover feedback and a steadier form", zh: "悬停反馈与更稳的表单" },
    summary: {
      en: "Controls react when you point at them, and the monitor form is harder to lose by accident.",
      zh: "控件在鼠标悬停时有了反馈，监控表单也不容易被误关。",
    },
    points: [
      { en: "The monitor form no longer closes when you click outside it, so a stray click cannot throw away what you typed; it has a close button in the top right.", zh: "监控表单不再因点击外部而关闭，误点不会丢掉已填内容，右上角新增了关闭按钮。" },
      { en: "The form's title, the monthly check estimate and the buttons stay in place while the fields in between scroll.", zh: "表单的标题、每月检测次数估算和按钮固定不动，中间的字段区域单独滚动。" },
      { en: "An info icon next to Depends on explains what a dependency is.", zh: "「依赖于」旁新增说明图标，悬停即可了解什么是依赖。" },
      { en: "Buttons, icon buttons, tabs, segmented controls and option cards change background or border on hover.", zh: "按钮、图标按钮、标签页、分段选择和选项卡片在悬停时会改变背景或边框。" },
      { en: "Links in the sidebar, docs, changelog and public pages are underlined or dimmed on hover, and buttons sink slightly when pressed.", zh: "侧边栏、文档、更新日志和公开页面中的链接在悬停时会出现下划线或变淡，按钮按下时会轻微下沉。" },
    ],
  },
  {
    id: "redirect-monitoring",
    date: "2026-10-23",
    edition: "community",
    title: { en: "Pick the expected status, check redirects", zh: "状态码改为选择，支持检查跳转" },
    summary: {
      en: "The expected status of an HTTP monitor is now chosen from a list, and a monitor that expects a redirect checks where it leads.",
      zh: "HTTP 监控的期望状态码改为下拉选择；期望跳转时，还能检查跳转的目的地。",
    },
    points: [
      { en: "Choose the expected status from the common ones instead of typing a number; a monitor with an unusual value keeps it.", zh: "期望状态码从常用值中选择，不用再手填数字；已有的特殊值会保留。" },
      { en: "With 301, 302, 303, 307 or 308 expected, the redirect is no longer followed, so the monitor passes on the redirect itself instead of failing on the page it leads to.", zh: "期望 301、302、303、307 或 308 时不再跟随跳转，监控按跳转本身判断，不会因为目的页面的状态码而失败。" },
      { en: "Optionally set where the redirect must lead, as a full URL or a path; a different Location fails the check and the error shows both.", zh: "可选填跳转必须指向的地址（完整 URL 或路径）；Location 不一致时检测失败，错误信息会同时显示实际值和期望值。" },
    ],
    link: { href: "/docs/api", label: { en: "Read the API docs", zh: "阅读 API 文档" } },
  },
  {
    id: "mcp-refresh-discovery",
    date: "2026-10-23",
    edition: "community",
    title: { en: "Discover MCP token renewal", zh: "MCP 令牌续期发现" },
    summary: { en: "MCP clients can discover the scope needed to request renewable access.", zh: "MCP 客户端现在可以发现申请可续期访问所需的权限。" },
    points: [{ en: "OAuth discovery advertises offline_access so clients can request a refresh token when connecting.", zh: "OAuth 发现文档公布 offline_access，方便客户端在连接时申请刷新令牌。" }],
    link: { href: "/docs/mcp", label: { en: "Read the MCP docs", zh: "阅读 MCP 文档" } },
  },
  {
    id: "password-changed-email",
    date: "2026-10-23",
    edition: "community",
    title: { en: "Email after a password reset", zh: "重置密码后发送邮件通知" },
    summary: {
      en: "When a password is changed with a reset link, the account's email address gets a notice.",
      zh: "通过重置链接修改密码后，账号邮箱会收到一封通知。",
    },
    points: [
      { en: "Resetting a password also signs the account out on every device.", zh: "重置密码后，该账号在所有设备上的登录都会退出。" },
      { en: "The email says the password was changed and links to a new reset, in case it wasn't you; it never contains the password or a token.", zh: "邮件说明密码已被更改，并附上再次重置的链接，以防不是本人操作；邮件中不含密码或令牌。" },
    ],
  },
  {
    id: "repeated-language-prefix-404",
    date: "2026-10-22",
    edition: "community",
    title: { en: "Repeated language prefix returns 404", zh: "重复的语言前缀返回 404" },
    summary: {
      en: "Addresses such as /zh-Hans/zh-Hans/status/example are no longer served as pages.",
      zh: "类似 /zh-Hans/zh-Hans/status/example 的地址不再被当作页面返回。",
    },
    points: [
      { en: "Search engines can no longer index endless copies of a page under a repeated /zh-Hans prefix.", zh: "搜索引擎不会再收录同一页面在重复 /zh-Hans 前缀下的无限副本。" },
    ],
  },
  {
    id: "node-security-release",
    date: "2026-10-22",
    edition: "community",
    title: { en: "Patched Node.js in Docker images", zh: "Docker 镜像升级到已修复的 Node.js" },
    summary: {
      en: "The Docker images now pin Node.js 22.23.4, which fixes the security issues in the 21 October Node.js releases.",
      zh: "Docker 镜像现在固定使用 Node.js 22.23.4，修复了 10 月 21 日 Node.js 安全版本中的漏洞。",
    },
    points: [
      {
        en: "The server and probe images build on node:22.23.4-alpine instead of a floating 22 tag.",
        zh: "服务端和探针镜像基于 node:22.23.4-alpine 构建，不再使用浮动的 22 标签。",
      },
      {
        en: "If you run the probe or server on your own Node.js, update to 22.23.4, 24.22.1 or 26.12.1; the supported range in package.json now says so.",
        zh: "如果你用自己的 Node.js 运行探针或服务端，请升级到 22.23.4、24.22.1 或 26.12.1；package.json 中的受支持版本范围已同步更新。",
      },
    ],
  },
  {
    id: "alerts-name-project",
    date: "2026-10-19",
    edition: "community",
    title: { en: "Alerts name the project", zh: "告警标明所属项目" },
    summary: {
      en: "When a workspace has several projects, every alert now says which project the monitor belongs to.",
      zh: "工作区有多个项目时，每条告警都会注明监控所属的项目。",
    },
    points: [
      { en: "Slack, Lark, Telegram and PagerDuty messages, push notifications and the subject of alert emails start with the project name in brackets, for example \"[favicon.im] WWW homepage is down\"; reminders, escalations and recovery messages do too.", zh: "Slack、飞书、Telegram、PagerDuty 消息、推送通知以及告警邮件主题都会以方括号标出项目名，例如“[favicon.im] WWW homepage is down”；提醒、升级和恢复消息同样如此。" },
      { en: "Alert emails also list the project in their details.", zh: "告警邮件的详情中也会列出所属项目。" },
      { en: "Webhook payloads always include a project field with the project's id and name.", zh: "Webhook 负载始终包含 project 字段，内含项目的 id 和名称。" },
      { en: "A workspace with a single project sees the same alerts as before.", zh: "只有一个项目的工作区，告警内容与之前完全相同。" },
    ],
  },
  {
    id: "workspace-menu-polish",
    date: "2026-10-19",
    edition: "community",
    title: { en: "Clearer project switcher and All projects view", zh: "更清晰的项目切换器与所有项目视图" },
    summary: {
      en: "The project switcher shows how many projects there are and that its list scrolls, and the All projects view is easier to follow.",
      zh: "项目切换器会显示项目数量并明确提示列表可滚动，“所有项目”视图也更易于使用。",
    },
    points: [
      { en: "The Projects and Workspaces headings show a count, and a long list fades at the edge that has more rows and has a slim scrollbar.", zh: "“项目”和“工作区”标题旁显示数量，较长的列表会在还有更多内容的一侧渐隐，并带有细滚动条。" },
      { en: "The All projects entry stays pinned above the scrolling project list.", zh: "“所有项目”一项固定在可滚动的项目列表上方。" },
      { en: "Project cards say \"1 monitor\" and \"1 open incident\" instead of \"1 monitors\".", zh: "项目卡片中的数量文案已修正，单数时不再显示复数形式。" },
      { en: "Monitors and Incidents show an All projects label beside the title while that view is active.", zh: "启用“所有项目”视图时，监控项和事件页面的标题旁会显示“所有项目”标签。" },
      { en: "The back link on a monitor, incident or status page opened from All projects returns to that view.", zh: "从“所有项目”打开监控项、事件或状态页后，返回链接会回到该视图。" },
    ],
  },
  {
    id: "all-projects-view",
    date: "2026-10-19",
    edition: "community",
    title: { en: "See all projects at once", zh: "一览所有项目" },
    summary: {
      en: "The project switcher has a new All projects view that lists monitors and incidents from every project in the workspace.",
      zh: "项目切换器新增“所有项目”视图，可在一处查看工作区内所有项目的监控项和事件。",
    },
    points: [
      { en: "Monitors and incidents show a project badge on each row, and a summary card per project shows its monitors, down count and open incidents.", zh: "监控项和事件的每一行都带有项目标记，每个项目还有一张摘要卡片，显示监控数、故障数和未解决事件数。" },
      { en: "The view is read-only: pages that belong to one project ask you to choose a project, and opening a monitor or incident switches to its project.", zh: "该视图为只读：属于单个项目的页面会提示先选择项目，打开某个监控项或事件时会切换到它所在的项目。" },
      { en: "The API accepts x-project-id: all for reads, and GET /projects/overview returns per-project totals; writes in this mode return 400.", zh: "API 的读取请求可使用 x-project-id: all，GET /projects/overview 返回各项目汇总；此模式下的写入请求返回 400。" },
    ],
    link: { href: "/docs/api", label: { en: "Read the API docs", zh: "阅读 API 文档" } },
  },
  {
    id: "docs-fixes-3",
    date: "2026-10-17",
    edition: "community",
    title: { en: "Clearer subscription docs and small fixes", zh: "更清晰的订阅文档与小修复" },
    summary: {
      en: "The subscribe docs now describe what happens when an address subscribes twice, and a postmortem goes private when a new update reopens its incident.",
      zh: "订阅文档现在写明同一邮箱重复订阅时的处理方式；新的更新重新打开事件时，已发布的复盘会转为私有。",
    },
    points: [
      { en: "Subscribing again replaces the language and components of a pending address and sends the confirmation email again; a confirmed address gets no mail and no change.", zh: "重复订阅时，待确认的邮箱会以最新的语言和组件覆盖原有选择并再次收到确认邮件；已确认的邮箱不会收到邮件，也不会有改动。" },
      { en: "The per-address subscribe limit is shared by everyone, so someone else can delay your confirmation mail by submitting your address repeatedly.", zh: "每个邮箱的订阅限流对所有人共用，他人反复提交你的邮箱，可能会延迟你的确认邮件。" },
      { en: "Posting a non-resolved update to a resolved incident reopens it and withdraws its published postmortem, the same as an automatic reopen.", zh: "对已解决的事件发布未解决状态的更新会重新打开它，并撤回已发布的复盘，与自动重开的处理一致。" },
      { en: "On the status page, maintenance times are marked up as dates for browsers and readers.", zh: "状态页上的维护时间现在带有机器可读的日期标记。" },
    ],
    link: { href: "/docs/api", label: { en: "Read the API docs", zh: "阅读 API 文档" } },
  },
  {
    id: "reliability-fixes-4",
    date: "2026-10-17",
    edition: "community",
    title: { en: "More reliable alerts and checks", zh: "更可靠的告警与检测" },
    summary: {
      en: "Fewer missed \"down again\" alerts, fewer false outages from a prober that is offline, and safer retries.",
      zh: "减少漏发的“再次故障”告警，减少探测节点自身断网造成的误报，并让重试更安全。",
    },
    points: [
      { en: "A monitor that fails again after its recovery alert went out now always sends a \"down again\" alert; only flapping whose recovery was never announced stays quiet.", zh: "恢复告警已经发出后再次故障，现在一定会发送“再次故障”告警；只有恢复本身未通知过的反复抖动才会保持静默。" },
      { en: "An incident that was held back as flapping still gets its reminders and escalations if it keeps going.", zh: "因抖动被压制的事件，如果持续不恢复，仍会按设置发送提醒和升级通知。" },
      { en: "A failure that mixes a timeout with a network error on this machine is no longer mistaken for the prober being offline.", zh: "超时与本机网络错误混合出现的失败，不再被误判为探测节点自身断网。" },
      { en: "Reminders no longer stall behind many incidents that are under maintenance, and a person's manual resolve only suppresses the outage it belonged to.", zh: "提醒不再被大量处于维护期的事件堵住；人工解决只会抑制它所属的那一次故障。" },
      { en: "Checks no longer repeat a request that timed out after it was sent, and a mail provider error that is not about headers no longer causes a second email.", zh: "请求发出后超时不再被重复发送；与邮件头无关的邮件服务错误也不再导致重复发信。" },
    ],
  },
  {
    id: "zh-seo-metadata",
    date: "2026-10-17",
    edition: "community",
    title: { en: "Chinese titles for comparison pages", zh: "对比页的中文标题与描述" },
    summary: {
      en: "The Chinese versions of the alternatives and use-case pages now carry a Chinese title, description and FAQ data for search and link previews.",
      zh: "替代方案与使用场景页面的中文版现在带有中文标题、描述和常见问题数据，便于搜索引擎收录和链接预览。",
    },
    points: [
      { en: "Pages under /zh-Hans/alternatives and /zh-Hans/for no longer show the English title, description and share card text.", zh: "/zh-Hans/alternatives 与 /zh-Hans/for 下的页面不再显示英文标题、描述和分享卡片文字。" },
    ],
    link: { href: "/alternatives", label: { en: "See the comparison pages", zh: "查看对比页面" } },
  },
  {
    id: "public-surface-fixes-2",
    date: "2026-10-17",
    edition: "community",
    title: { en: "Status page and subscription fixes", zh: "状态页与订阅修复" },
    summary: {
      en: "Publishing or taking down a postmortem shows on the status page right away, and subscription and maintenance reminders are more dependable.",
      zh: "发布或撤下复盘后状态页会立即更新，订阅与维护提醒也更可靠。",
    },
    points: [
      { en: "Publishing or unpublishing a postmortem, opening an incident or posting an update refreshes the public status page at once on the instance that handled it; other instances catch up within 30 seconds.", zh: "发布或撤下复盘、创建事件、发布更新后，处理该请求的实例上的公开状态页会立即刷新；其他实例会在 30 秒内同步。" },
      { en: "Subscribing again before you confirm now keeps your newest language and component choice.", zh: "确认之前再次订阅，会保留你最新选择的语言和组件。" },
      { en: "A maintenance reminder is no longer held back by windows nobody follows, is not retried again and again when the plan's email allowance is used up, and is retried at most three times when every mail fails.", zh: "维护提醒不再被无人关注的维护窗口挤占；套餐邮件额度用完时不会每分钟重试；所有邮件都发送失败时最多重试三次。" },
      { en: "A status page without a project now lists the maintenance windows of the workspace's oldest project, like its incidents and subscribers.", zh: "未归属项目的状态页，现在与事件和订阅者一样，显示工作区最早项目的维护窗口。" },
      { en: "On Cloudflare, subscriber emails are still sent if the mail service rejects the unsubscribe headers.", zh: "在 Cloudflare 上，即使邮件服务拒绝退订邮件头，订阅者邮件仍会发出。" },
    ],
  },
  {
    id: "reliability-fixes-3",
    date: "2026-10-17",
    edition: "community",
    title: { en: "Fewer repeat alerts, steadier checks", zh: "减少重复告警，检测更稳" },
    summary: {
      en: "A monitor that keeps flipping no longer pages you over and over, and the next outage after you resolve an incident by hand alerts as usual.",
      zh: "反复抖动的监控项不再不停地提醒你；手动解决事件之后的下一次故障会照常告警。",
    },
    points: [
      { en: "The next outage after you resolve an incident yourself, in the app, with an API key or from an agent, alerts normally instead of being muted as flapping.", zh: "你手动（在应用内、通过 API Key 或智能体）解决事件后，下一次故障会照常告警，不会再被当作抖动静音。" },
      { en: "A monitor that goes down and up repeatedly sends at most one alert per 15 minutes for the same incident, as long as no recovery alert went out in between, and a retried alert for a reopened incident still says \"again\" on chat and webhook channels.", zh: "监控项反复下线、恢复时，只要期间没有发出过恢复告警，同一事件每 15 分钟最多告警一次；重试发送的重开事件告警在聊天和 Webhook 渠道中仍会写明“再次”。" },
      { en: "A published postmortem is withdrawn when its incident is reopened, so it is not republished by the next recovery.", zh: "事件被重新打开时，已发布的复盘会被撤回，不会在下一次恢复时再次公开。" },
      { en: "With ALLOW_PRIVATE_TARGETS on, the check that tells a down target from a prober without internet now still works for public names, and an unusable SELFCHECK_URLS logs a warning and falls back to the defaults.", zh: "开启 ALLOW_PRIVATE_TARGETS 后，用于区分目标故障与探测节点断网的自检对公网域名依然有效；SELFCHECK_URLS 无效时会记录警告并使用默认地址。" },
      { en: "A target with several addresses is no longer reported down only because one address hangs.", zh: "目标有多个地址时，不再因其中一个地址无响应而被判定为故障。" },
    ],
  },
  {
    id: "public-surface-fixes",
    date: "2026-10-17",
    edition: "community",
    title: { en: "Status page and API fixes", zh: "状态页与接口修复" },
    summary: {
      en: "Manual incidents stay on their own project's status pages, write-ups are published only when you say so, and subscribing is harder to abuse.",
      zh: "手动事件只出现在所属项目的状态页，复盘内容需要你确认才会公开，订阅接口也更难被滥用。",
    },
    points: [
      { en: "An incident without a monitor now shows only on the status pages and subscriber lists of its own project.", zh: "没有关联监控项的事件，现在只会出现在所属项目的状态页和订阅者通知中。" },
      { en: "Root cause and postmortem stay private until you tick Publish to the status page; write-ups saved before this change are private until you publish them again, and a resolved update can no longer be internal.", zh: "根因和复盘在你勾选「发布到状态页」之前保持私有；此前保存的内容需要重新发布才会公开，已解决的更新也不能再设为内部。" },
      { en: "Subscribing is limited per address, a confirmed address no longer receives repeat mail, and emails carry one-click unsubscribe (a confirmation page replaces the old link-click removal).", zh: "订阅按邮箱地址限速，已确认的地址不再收到重复邮件；邮件支持一键退订，退订链接会先显示确认页。" },
      { en: "The amber threshold on status pages defaults to 98%, maintenance reminders are retried when sending fails, and the public MCP toggle is worded clearly, with JSON-RPC batches capped at 10 requests.", zh: "状态页黄色阈值默认为 98%，维护提醒发送失败时会重试，公开 MCP 开关的说明更清晰，JSON-RPC 批量请求上限为 10 个。" },
      { en: "Status pages list upcoming and running maintenance windows, and documentation pages are included in the sitemap.", zh: "状态页会显示即将开始和进行中的维护窗口，文档页面也已加入站点地图。" },
    ],
    link: { href: "/docs/api", label: { en: "Read the API docs", zh: "阅读 API 文档" } },
  },
  {
    id: "reliability-fixes-2",
    date: "2026-10-17",
    edition: "community",
    title: { en: "More reliable incidents and checks", zh: "事件与检测更可靠" },
    summary: {
      en: "A reopened incident now tells you it is back, a person's resolution stands, and TCP and database checks try every address of a name.",
      zh: "重新打开的事件现在会通知你，人工解决的事件不会被自动重开，TCP 与数据库检测会依次尝试域名的所有地址。",
    },
    points: [
      { en: "When a monitor fails again within 10 minutes of recovering, the reopened incident is unacknowledged again, restarts its reminders and escalation, and sends a \"down again\" alert to chat and webhook channels (email and push alerts do not say \"again\").", zh: "监控项在恢复后 10 分钟内再次失败时，重新打开的事件会回到未确认状态，重新开始提醒和升级，并向聊天和 Webhook 渠道发送“再次故障”告警（邮件和推送告警不带“再次”字样）。" },
      { en: "An incident that a person resolved is never reopened by a later failure, and a monitor whose outage was muted by a dependency does not open an incident after a person resolved one meanwhile.", zh: "人工解决的事件不会被之后的失败重新打开；因依赖而被静音的监控项，在期间有人工解决事件后，也不会再补开事件。" },
      { en: "A queued alert retry is skipped when the incident has since been resolved (for a down alert) or reopened (for a recovery alert), and a reminder no longer uses up one of its repeats while a maintenance window silences it.", zh: "排队重试的告警在事件已解决（故障告警）或已重新打开（恢复告警）时会被跳过；维护窗口内被静音的提醒也不再消耗提醒次数。" },
      { en: "TCP and database checks try every address a name resolves to, IPv4 first, and report a failure from the checker's own network only when no address connected; a lookup that went stale is refreshed once after a failed connection.", zh: "TCP 与数据库检测会依次尝试域名解析出的所有地址（IPv4 优先），只有所有地址都无法连接时才会把检测端自身的网络故障判为无效结果；连接失败后会重新解析一次过期的 DNS 结果。" },
      { en: "Set SELFCHECK_URLS to choose the URLs used to tell a down target from an offline checker (empty turns it off); targets that resolve to private addresses skip it, and gzip or Brotli answers to pinned requests are decompressed.", zh: "可通过 SELFCHECK_URLS 指定用于区分目标故障与检测端断网的网址（留空则关闭）；解析到内网地址的目标会跳过该检查，固定地址请求收到的 gzip 或 Brotli 响应也会被正确解压。" },
    ],
  },
  {
    id: "comparison-and-use-case-pages",
    date: "2026-10-17",
    edition: "community",
    title: { en: "Comparison and use-case pages", zh: "对比与使用场景页面" },
    summary: {
      en: "New pages compare OpenUptime with other uptime tools and show how SaaS teams, agencies, online stores and DevOps teams set it up.",
      zh: "新增页面把 OpenUptime 与其他可用性监控工具做对比，并介绍 SaaS 团队、代理机构、电商和 DevOps 团队的配置方式。",
    },
    points: [
      { en: "Alternatives pages for UptimeRobot, Better Stack, Pingdom, StatusCake and Uptime Kuma list what OpenUptime has, what it lacks, who each tool suits and how to move monitors over with the JSON import.", zh: "UptimeRobot、Better Stack、Pingdom、StatusCake 和 Uptime Kuma 的对比页，列出 OpenUptime 有什么、缺什么、各自适合谁，以及如何用 JSON 导入迁移监控项。" },
      { en: "Use-case pages for SaaS, agencies, e-commerce and DevOps teams map concrete monitoring scenarios to monitor types, status pages and alert routing.", zh: "面向 SaaS、代理机构、电商和 DevOps 团队的使用场景页，把具体的监控场景对应到监控类型、状态页和告警路由。" },
    ],
    link: { href: "/alternatives", label: { en: "See the comparisons", zh: "查看对比" } },
  },
  {
    id: "incident-records",
    date: "2026-10-17",
    edition: "community",
    title: { en: "Richer incident records", zh: "更完整的事件记录" },
    summary: {
      en: "Incidents now have a number, a root cause and a postmortem, and each update can be kept internal.",
      zh: "事件现在有编号、根因和复盘，每条更新也可以设为仅内部可见。",
    },
    points: [
      { en: "Every incident gets a number that counts up inside its project (INC-12), shown in the list, on the incident page and in the API; search the list by number or title.", zh: "每个事件在所属项目内获得递增编号（如 INC-12），显示在列表、事件详情页和 API 中；列表可按编号或标题搜索。" },
      { en: "Write a root cause (up to 500 characters) and a postmortem (up to 20000) on the incident page or with PATCH /incidents/:id; both stay private until you publish them, and then appear on the public status page once the incident is resolved.", zh: "可在事件页或通过 PATCH /incidents/:id 填写根因（最多 500 字符）和复盘（最多 20000 字符）；两者在你发布之前保持私有，发布后于事件解决时显示在公开状态页上。" },
      { en: "Post an update as an internal note: it is visible to your team only and never reaches status pages, the RSS feed or subscriber emails. Updates stay public by default.", zh: "更新可以作为内部备注发布：仅团队可见，不会出现在状态页、RSS 订阅源或订阅者邮件中。更新默认仍为公开。" },
      { en: "The MCP tools gain an update_incident tool and a visibility option on create_incident and post_incident_update.", zh: "MCP 工具新增 update_incident，create_incident 与 post_incident_update 新增 visibility 选项。" },
    ],
    link: { href: "/docs/api", label: { en: "Read the API docs", zh: "阅读 API 文档" } },
  },
  {
    id: "push-critical-alerts",
    date: "2026-10-17",
    edition: "community",
    title: { en: "Critical push alerts and cleaner devices", zh: "紧急推送与设备清理" },
    summary: { en: "Phones can opt in to critical down alerts, and push notifications stay tidier.", zh: "手机可以选择接收紧急故障提醒，推送通知也更整洁。" },
    points: [
      { en: "Register a device with critical turned on and down alerts can break through Do Not Disturb; recoveries stay quiet.", zh: "注册设备时开启 critical，故障提醒即可突破勿扰模式，恢复通知仍保持安静。" },
      { en: "Down alerts without the opt-in are now marked time-sensitive, and reminders for one incident replace the earlier banner.", zh: "未开启时，故障提醒会标记为 time-sensitive，同一事件的提醒会替换之前的横幅。" },
      { en: "Devices that have not registered for 180 days are removed automatically.", zh: "180 天未重新注册的设备会被自动移除。" },
    ],
    link: { href: "/docs/api#push", label: { en: "Read the push API docs", zh: "阅读推送接口文档" } },
  },
  {
    id: "backup-restore-docs",
    date: "2026-10-17",
    edition: "community",
    title: { en: "Backup and restore guide", zh: "备份与恢复指南" },
    summary: {
      en: "A new docs page explains how to back up and restore the database of a Docker deployment.",
      zh: "新的文档页说明如何备份和恢复 Docker 部署的数据库。",
    },
    points: [
      { en: "Back up with pg_dump in the compressed custom format, then try the dump on a scratch database before relying on it.", zh: "用 pg_dump 的压缩 custom 格式备份，并先在临时数据库里试恢复，确认可用。" },
      { en: "The restore steps stop the app, take a safety dump, restore with pg_restore and start the app again; a section covers moving to a new server.", zh: "恢复步骤依次为停止应用、先做一份安全备份、用 pg_restore 恢复、再启动应用；另有一节说明如何迁到新服务器。" },
    ],
    link: { href: "/docs/backup", label: { en: "Read the backup guide", zh: "阅读备份指南" } },
  },
  {
    id: "quieter-incidents",
    date: "2026-10-17",
    edition: "community",
    title: { en: "Fewer noisy incidents", zh: "减少噪音事件" },
    summary: {
      en: "Monitors can now depend on each other, wait for several regions to agree, and reopen a just-resolved incident instead of opening a second one.",
      zh: "监控项现在可以相互依赖、等待多个区域一致失败，并在刚恢复又失败时重新打开原事件，而不是新建事件。",
    },
    points: [
      { en: "A monitor can depend on another monitor of the same project: while that one is down, this one still records its status but opens no incident and sends no alert.", zh: "监控项可以依赖同一项目中的另一个监控项：被依赖的监控项故障期间，它仍会记录自己的状态，但不会创建事件，也不会发送告警。" },
      { en: "With several regions, choose how many must fail before a monitor goes down; the number never exceeds the regions that answered, so a region that is itself down cannot block an alert.", zh: "使用多个区域时，可以选择需要多少个区域失败才判定为故障；该数量不会超过实际应答的区域数，因此某个区域自身故障不会阻止告警。" },
      { en: "A failure within 10 minutes of an outage resolving reopens that incident instead of opening a second one, unless a person resolved it.", zh: "故障恢复后 10 分钟内再次失败，会重新打开原来的事件，而不是创建新事件（人工解决的事件除外）。" },
      { en: "Slow-response incidents are no longer opened during a maintenance window.", zh: "维护窗口期间不再创建响应变慢的事件。" },
      { en: "Automatic incidents now show why they opened, for example how many regions failed.", zh: "自动创建的事件现在会显示创建原因，例如有几个区域失败。" },
    ],
    link: { href: "/docs/regions", label: { en: "Read the multi-region docs", zh: "阅读多区域检测文档" } },
  },
  {
    id: "target-address-pinning",
    date: "2026-10-17",
    edition: "community",
    title: { en: "Safer checks against private addresses", zh: "更安全的内网地址防护" },
    summary: {
      en: "A check now connects to the exact address that was verified as public, so a hostname cannot switch to an internal address in between.",
      zh: "检测现在会连接到已验证为公网的那个地址，主机名无法在验证之后改指向内网地址。",
    },
    points: [
      { en: "HTTP checks and webhook alerts connect to the verified address on every redirect hop, while the certificate is still checked against the hostname.", zh: "HTTP 检测和 Webhook 告警在每一次跳转时都连接到已验证的地址，证书仍然按主机名校验。" },
      { en: "A hostname that cannot be resolved is reported as unresolvable instead of being tried anyway.", zh: "无法解析的主机名会直接报告为无法解析，不再继续尝试连接。" },
      { en: "Keyword checks read at most 1 MB of a response, and a Lark webhook reply is read up to 64 KB, so a huge response cannot be pulled in.", zh: "关键字检测最多读取响应的 1 MB,Lark Webhook 的回复最多读取 64 KB，过大的响应不会被完整下载。" },
      { en: "Private addresses are still refused by default; ALLOW_PRIVATE_TARGETS=true keeps working as before.", zh: "默认仍然拒绝私有地址；ALLOW_PRIVATE_TARGETS=true 的行为不变。" },
    ],
  },
  {
    id: "prober-self-check",
    date: "2026-10-17",
    edition: "community",
    title: { en: "No false outages when the checker is offline", zh: "检测端断网时不再误报故障" },
    summary: {
      en: "When a check fails to connect, OpenUptime first makes sure the machine running it can reach the internet, and discards the result if it cannot.",
      zh: "检测连接失败时，OpenUptime 会先确认执行检测的机器自身能上网；如果不能，就丢弃这次结果。",
    },
    points: [
      { en: "A network failure on the checker's side no longer counts as a failed check, opens an incident or sends an alert.", zh: "检测端自身的网络故障不再计为失败检测，也不会创建事件或发送告警。" },
      { en: "A region whose probe is offline is left out of the run instead of voting the monitor down.", zh: "探测节点自身离线时，该区域不再参与判定，也不会把监控项判为故障。" },
      { en: "Errors that only the checker's own network can cause, such as a missing IPv6 route, are no longer blamed on your service.", zh: "只可能由检测端自身网络引起的错误（例如没有 IPv6 路由）不会再被算作你的服务故障。" },
      { en: "Monitors on private addresses, including names that resolve to one, are not affected, since they do not depend on the public internet.", zh: "监控内网地址（包括解析到内网地址的域名）的监控项不受影响，因为它们不依赖公网。" },
    ],
  },
  {
    id: "reliable-alert-delivery",
    date: "2026-10-17",
    edition: "community",
    title: { en: "Reliable, explained alert delivery", zh: "更可靠、可追溯的告警送达" },
    summary: {
      en: "Each alert is sent exactly once, every skipped or failed one says why, and unanswered incidents can repeat and escalate.",
      zh: "每条告警只会发送一次，被跳过或失败的告警会写明原因，无人响应的事件还可以重复提醒并逐级升级。",
    },
    points: [
      { en: "Two servers can no longer send the same alert twice, and alerts left half-sent after a crash are retried or marked failed.", zh: "两台服务器不会再重复发送同一条告警；因崩溃而卡在发送中的告警会被重试或标记为失败。" },
      { en: "An incident page now lists every notification with its status and, when it was skipped or failed, the reason.", zh: "事件页面现在列出每条通知及其状态；被跳过或失败时会显示原因。" },
      { en: "Repeat an unacknowledged alert every 5, 10, 15, 30 or 60 minutes, up to 10 times, to the mobile app and optionally email; if several repeats were missed only the latest is sent.", zh: "未确认的告警可每 5、10、15、30 或 60 分钟重复一次（最多 10 次），发送到手机 App，也可选择同时发邮件；错过多次时只发送最近一次。" },
      { en: "Set up to 3 escalation levels per project: if nobody acknowledges the incident after the delay, the next channels are notified. Acknowledging or resolving stops both.", zh: "每个项目最多设置 3 级升级：超过延迟仍无人确认事件时，通知下一级渠道。确认或解决事件后，重复与升级都会停止。" },
    ],
  },
  {
    id: "public-status-mcp",
    date: "2026-10-17",
    edition: "community",
    title: { en: "Read status pages from AI agents", zh: "AI 智能体可读取状态页" },
    summary: {
      en: "A public MCP endpoint lets an agent read a status page by its slug without signing in.",
      zh: "公开的 MCP 端点让 AI 智能体无需登录即可按 slug 读取状态页。",
    },
    points: [
      { en: "Three read-only tools, status_page_overview, status_page_incidents and status_page_maintenance, are served at /api/mcp/public; the existing tools still require authorization.", zh: "三个只读工具 status_page_overview、status_page_incidents 和 status_page_maintenance 在 /api/mcp/public 提供；原有工具仍需授权。" },
      { en: "Each page has a short llms.txt, and /.well-known/mcp.json lists the MCP endpoints.", zh: "每个状态页都有一份简短的 llms.txt,/.well-known/mcp.json 列出 MCP 端点。" },
      { en: "A page owner can switch the MCP tools off per page with “Allow the public MCP tools to read this page”; the page, its feeds and llms.txt stay public.", zh: "页面所有者可以用“允许公开的 MCP 工具读取此页面”按页关闭 MCP 工具；页面、订阅源和 llms.txt 仍然公开。" },
      { en: "The MCP docs now start with the one-line claude mcp add command.", zh: "MCP 文档现在以一行 claude mcp add 命令开头。" },
    ],
    link: { href: "/docs/mcp#public", label: { en: "Read the MCP docs", zh: "阅读 MCP 文档" } },
  },
  {
    id: "monthly-uptime-report",
    date: "2026-10-17",
    edition: "community",
    title: { en: "Monthly uptime report by email", zh: "月度可用率邮件报告" },
    summary: {
      en: "Workspace owners can opt in to an email with last month's uptime for every monitor.",
      zh: "工作区所有者可以选择接收邮件，查看上个月每个监控项的可用率。",
    },
    points: [
      { en: "Turn it on under Settings → Monthly report; it is off by default and sent once per month in the first days of the month.", zh: "在“设置 → 月度报告”中开启；默认关闭，每月初发送一次。" },
      { en: "The report lists uptime, downtime minutes and the number of incidents per monitor.", zh: "报告列出每个监控项的可用率、停机分钟数和事件数量。" },
    ],
    cloud: { en: "The report email counts toward the plan's monthly email allowance.", zh: "报告邮件计入套餐的每月邮件额度。" },
  },
  {
    id: "maintenance-reminders",
    date: "2026-10-17",
    edition: "community",
    title: { en: "Maintenance calendar and reminders", zh: "维护日历与提醒" },
    summary: {
      en: "Scheduled maintenance can be followed in a calendar app, and subscribers get a reminder before it starts.",
      zh: "可以在日历应用中订阅计划维护，订阅者会在维护开始前收到提醒。",
    },
    points: [
      { en: "Every status page serves its maintenance windows as an iCalendar feed at maintenance.ics.", zh: "每个状态页都以 maintenance.ics 提供维护窗口的 iCalendar 订阅源。" },
      { en: "Confirmed subscribers get one email before a window starts, 24 hours by default; set the lead time from 0 to 168 hours in the status page editor, where 0 turns it off.", zh: "已确认的订阅者会在维护窗口开始前收到一封邮件，默认提前 24 小时；可在状态页编辑界面设置 0 到 168 小时，0 表示关闭。" },
    ],
    cloud: { en: "Reminder emails count toward the plan's monthly email allowance.", zh: "提醒邮件计入套餐的每月邮件额度。" },
    link: { href: "/docs/embed#feeds", label: { en: "Read about feeds and the calendar", zh: "阅读订阅源与日历文档" } },
  },
  {
    id: "status-page-uptime-colors",
    date: "2026-10-17",
    edition: "community",
    title: { en: "Choose the uptime bar colors", zh: "自定义可用率条颜色" },
    summary: {
      en: "Each status page can set where its daily uptime bars turn amber and red.",
      zh: "每个状态页都可以设置每日可用率条何时变为琥珀色和红色。",
    },
    points: [
      { en: "Set two thresholds under Uptime and notifications in the editor; the defaults are 99.9% for green and 98% for amber.", zh: "在编辑界面的“可用率与通知”中设置两个阈值，默认绿色 99.9%、琥珀色 98%。" },
      { en: "The amber value must be lower than the green one.", zh: "琥珀色阈值必须低于绿色阈值。" },
    ],
  },
  {
    id: "status-page-feeds-subscribers",
    date: "2026-10-17",
    edition: "community",
    title: { en: "Better feeds and subscriptions", zh: "更好的订阅源与订阅" },
    summary: {
      en: "Status pages get a combined RSS feed and an embeddable Markdown badge, and subscribers get more control.",
      zh: "状态页新增合并的 RSS 订阅源和可嵌入的 Markdown 徽章，订阅者拥有更多控制。",
    },
    points: [
      { en: "rss.xml lists the latest 50 incidents and maintenance windows, and the status page links to it so feed readers find it.", zh: "rss.xml 列出最近 50 条事件和维护窗口，状态页中带有它的链接，RSS 阅读器可自动发现。" },
      { en: "The editor's Embed card adds a Markdown badge snippet and the feed and calendar addresses.", zh: "编辑界面的“嵌入”卡片新增 Markdown 徽章代码，以及订阅源和日历地址。" },
      { en: "Visitors can subscribe to only the components they care about.", zh: "访客可以只订阅关心的组件。" },
      { en: "Entering an address again sends a fresh confirmation or unsubscribe link, so an expired or lost link can be replaced.", zh: "再次输入邮箱会重新发送确认或退订链接，过期或丢失的链接可以补发。" },
    ],
    link: { href: "/docs/embed", label: { en: "Read the embed docs", zh: "阅读嵌入文档" } },
  },
  {
    id: "docker-scheduler-watchdog",
    date: "2026-10-17",
    edition: "community",
    title: { en: "Self-hosted restarts a stuck scheduler", zh: "自托管调度卡死时自动重启" },
    summary: {
      en: "A self-hosted container now restarts itself if the check scheduler hangs, instead of silently stopping checks.",
      zh: "自托管容器在检测调度卡死时会自动重启，不再悄悄停止检测。",
    },
    points: [
      { en: "If one scheduling round runs for more than five minutes, for example on a hung database call, the process exits and Docker's restart policy starts it again.", zh: "如果某一轮调度运行超过五分钟（例如数据库调用卡住），进程会退出，由 Docker 的重启策略重新拉起。" },
      { en: "Rounds that fail quickly, such as during a database outage, are unaffected and retry on the next round.", zh: "快速失败的调度（例如数据库故障期间）不受影响，下一轮会重试。" },
    ],
  },
  {
    id: "ios-testflight-beta",
    date: "2026-10-17",
    edition: "community",
    title: { en: "iOS app in public beta", zh: "iOS 应用公开测试" },
    summary: {
      en: "The OpenUptime iOS app is in public beta on TestFlight.",
      zh: "OpenUptime iOS 应用现已通过 TestFlight 公开测试。",
    },
    points: [
      { en: "Join the beta from the iOS page with one tap on TestFlight.", zh: "在 iOS 页面点一下即可通过 TestFlight 加入测试。" },
    ],
    link: { href: "/ios", label: { en: "Join the iOS beta", zh: "加入 iOS 测试" } },
  },
  {
    id: "not-found-page",
    date: "2026-10-16",
    edition: "community",
    title: { en: "A friendlier 404 page", zh: "更友好的 404 页面" },
    summary: {
      en: "A link that leads nowhere now shows a short page styled like a status board, with a way back.",
      zh: "打不开的链接现在会显示一个状态板风格的简短页面，并给出返回的路径。",
    },
    points: [
      { en: "The page shows the address that was not found and links back to the home page and to the services list.", zh: "页面会显示未找到的地址，并提供回到首页和服务列表的链接。" },
    ],
  },
  {
    id: "faster-status-pages",
    date: "2026-10-16",
    edition: "community",
    title: { en: "Faster public status pages", zh: "更快的公开状态页" },
    summary: {
      en: "Public status pages load faster, including when you self-host with Docker.",
      zh: "公开状态页加载更快，自托管（Docker）部署同样适用。",
    },
    points: [
      {
        en: "A status page and its incident history are now read at the same time, and a page is served from a short-lived copy instead of being worked out again on every visit. The copy lives in memory, and on Cloudflare Workers it is also shared through the data centre's cache.",
        zh: "状态页与事件历史现在同时读取，页面内容会短暂保留一份副本，不必每次访问都重新计算。副本保存在内存中；在 Cloudflare Workers 上还会通过机房缓存共享。",
      },
      {
        en: "Changes you make to a status page show up on the public page within 30 seconds.",
        zh: "对状态页的修改会在 30 秒内显示到公开页面上。",
      },
      {
        en: "A page that is not in the cache is built with fewer database round trips, so the first visit is quicker, and the days in each uptime bar now always come in date order.",
        zh: "缓存未命中的页面减少了数据库往返次数，首次访问更快；每条可用率柱状图中的日期现在始终按时间排序。",
      },
    ],
  },
  {
    id: "mcp-registry",
    date: "2026-10-15",
    edition: "community",
    title: { en: "Listed in the MCP Registry", zh: "收录到 MCP Registry" },
    summary: {
      en: "The OpenUptime MCP server can now be found in the official MCP Registry as app.openuptime/mcp.",
      zh: "OpenUptime 的 MCP 服务现在可以在官方 MCP Registry 中以 app.openuptime/mcp 找到。",
    },
    points: [
      { en: "The MCP docs gain example prompts and a troubleshooting section for authorization and scope problems.", zh: "MCP 文档新增示例提示词，以及授权和范围问题的排错说明。" },
      { en: "An agent skill for the common workflows installs with npx skills add becoolme/openuptime.", zh: "常见流程的 Agent 技能可用 npx skills add becoolme/openuptime 安装。" },
      { en: "The repository ships a server.json describing the server, and the README explains how to connect.", zh: "仓库新增描述该服务的 server.json，README 也补充了接入方式。" },
    ],
    link: { href: "/docs/mcp", label: { en: "Read the MCP docs", zh: "阅读 MCP 文档" } },
  },
  {
    id: "verify-bar-no-resend",
    date: "2026-10-15",
    edition: "community",
    title: { en: "No duplicate verification emails", zh: "不再重复发送验证邮件" },
    summary: {
      en: "The email verification banner no longer offers a resend button right after sign-up.",
      zh: "注册后的邮箱验证提示条不再显示“发送验证邮件”按钮。",
    },
    points: [
      { en: "The verification email is sent automatically at sign-up, so the banner only tells you where it went. You can still request a new one from the Account page.", zh: "验证邮件会在注册时自动发送，提示条只告知发送到哪个邮箱，避免重复点击多发一封；仍可在“账号”页重新发送。" },
    ],
  },
  {
    id: "ios-app-page",
    date: "2026-10-14",
    edition: "community",
    title: { en: "iOS app page", zh: "iOS 应用页面" },
    summary: {
      en: "The website now has a page for the OpenUptime iOS app, linked from the footer.",
      zh: "网站新增 iOS 应用页面，并在页脚提供入口。",
    },
    points: [
      { en: "The page says what the app does and shows where to install it, or that it is coming soon.", zh: "页面介绍应用的功能，并给出安装入口；尚未发布时显示“即将上线”。" },
    ],
    link: { href: "/ios", label: { en: "See the iOS app page", zh: "查看 iOS 应用页面" } },
  },
  {
    id: "push-notifications-ios",
    date: "2026-10-14",
    edition: "community",
    title: { en: "Push alerts to the iOS app", zh: "iOS 应用推送告警" },
    summary: {
      en: "Alerts can now arrive as push notifications on the phones of your workspace members.",
      zh: "告警现在可以作为推送通知，发送到工作区成员的手机上。",
    },
    points: [
      { en: "Add a Mobile app (push) channel and every member who signed in on the app gets down and recovery alerts, in their own language.", zh: "添加“手机 App 推送”渠道后，在应用中登录过的每位成员都会收到宕机与恢复告警，并使用各自的语言。" },
      { en: "The first phone an owner or admin registers creates the channel for the workspace, so alerts start without any setup.", zh: "所有者或管理员注册第一台手机时会自动为工作区创建该渠道，无需额外设置。" },
      { en: "Self-hosted servers need their own Apple push key; the setup is described in the self-hosting guide.", zh: "自托管服务器需要配置自己的 Apple 推送密钥，步骤见自托管指南。" },
    ],
    cloud: { en: "Push is set up on the hosted service; nothing to configure.", zh: "托管服务已配置好推送，无需设置。" },
    link: { href: "/docs/self-host#apns", label: { en: "Read the push setup guide", zh: "阅读推送配置指南" } },
  },
  {
    id: "api-key-qr-code",
    date: "2026-10-14",
    edition: "community",
    title: { en: "Connect the mobile app with a QR code", zh: "用二维码连接移动应用" },
    summary: {
      en: "A new API key now comes with a QR code that the mobile app can scan.",
      zh: "新建 API 密钥后会同时显示二维码，移动应用扫一下即可连接。",
    },
    points: [
      { en: "The code carries this server's address and the new key, shown once with the key, so keep it private.", zh: "二维码包含此服务器地址和新密钥，与密钥一起只显示一次，请勿外传。" },
    ],
  },
  {
    id: "email-takeover-protection",
    date: "2026-10-14",
    edition: "community",
    title: { en: "Protection for unverified email accounts", zh: "未验证邮箱账号保护" },
    summary: {
      en: "Signing in with GitHub now clears any password someone else set on an unverified account with your email.",
      zh: "用 GitHub 登录时，会清除他人在使用你邮箱的未验证账号上设置的密码。",
    },
    points: [
      { en: "The password, sessions, API keys and two-factor setup on that account are removed, so only you can use it.", zh: "该账号上的密码、会话、API 密钥和两步验证设置都会被移除，只有你能使用它。" },
      { en: "You can sign in with GitHub even when someone registered your email before you.", zh: "即使有人比你先用你的邮箱注册，你也可以用 GitHub 登录。" },
    ],
  },
  {
    id: "github-sign-in-and-linking",
    date: "2026-10-14",
    edition: "community",
    title: { en: "Sign in with GitHub and connect it to your account", zh: "GitHub 登录与账号关联" },
    summary: {
      en: "GitHub can be connected to an existing account, and the mobile app can sign in with it.",
      zh: "可以把 GitHub 关联到现有账号，移动应用也能用它登录。",
    },
    points: [
      { en: "Account has a Connected accounts block to connect or disconnect GitHub, even when its email differs from yours; after connecting, it shows which GitHub account is linked.", zh: "账号页新增“已关联的账号”，可关联或取消关联 GitHub，GitHub 邮箱可以与账号邮箱不同；关联完成后会显示已关联的 GitHub 账号。" },
      { en: "The last way to sign in cannot be disconnected, and a GitHub address is only matched to an existing account when GitHub reports it as verified.", zh: "最后一种登录方式无法取消关联；只有 GitHub 报告邮箱已验证时，才会按邮箱匹配已有账号。" },
      { en: "Native apps can finish GitHub sign-in with a single-use token that is valid for 60 seconds; /api/config reports it as auth.nativeHandoff.", zh: "原生应用可用有效期 60 秒、只能使用一次的令牌完成 GitHub 登录；/api/config 以 auth.nativeHandoff 报告该能力。" },
      { en: "Accounts that signed up with GitHub have no password: Connected accounts explains how to set one through the forgot-password email, and deleting the account no longer asks for it, only a recent sign-in.", zh: "用 GitHub 注册的账号没有密码：已关联账号卡片说明可通过“忘记密码”邮件设置密码，删除账号也不再要求输入密码，只需最近登录过。" },
      { en: "Self-hosting docs now explain how to create the GitHub OAuth App, the callback URL and troubleshooting.", zh: "自托管文档新增 GitHub OAuth App 的创建方法、回调地址和排错说明。" },
    ],
    link: { href: "/docs/self-host#github", label: { en: "Read the GitHub sign-in setup", zh: "阅读 GitHub 登录配置" } },
  },
  {
    id: "server-config-endpoint",
    date: "2026-10-14",
    edition: "community",
    title: { en: "Server capabilities endpoint", zh: "服务器能力接口" },
    summary: {
      en: "Clients can ask a server what it supports before anyone signs in.",
      zh: "客户端可以在登录之前查询服务器支持哪些功能。",
    },
    points: [
      { en: "GET /api/config reports the API version, the sign-in methods, whether sign-up and Turnstile are on, and whether the server can send email.", zh: "GET /api/config 返回 API 版本、可用的登录方式、是否开放注册和启用 Turnstile，以及服务器能否发送邮件。" },
      { en: "The existing /api/auth-providers answer is unchanged.", zh: "原有的 /api/auth-providers 返回内容保持不变。" },
    ],
  },
  {
    id: "api-keys-table-layout",
    date: "2026-10-14",
    edition: "community",
    title: { en: "API keys table layout fixed", zh: "修复 API 密钥列表布局" },
    summary: {
      en: "The Revoke button on the API keys page no longer wraps onto a second line.",
      zh: "API 密钥页面的“撤销”按钮不再换到第二行。",
    },
    points: [
      {
        en: "Name, key, projects and created time line up in one row, on desktop and on phones.",
        zh: "名称、密钥、项目和创建时间在桌面和手机上都排成一行。",
      },
    ],
  },
  {
    id: "language-follows-your-choice",
    date: "2026-10-13",
    edition: "community",
    title: { en: "Language follows your choice", zh: "语言以你的选择为准" },
    summary: {
      en: "The site no longer switches language on its own because of your browser settings.",
      zh: "网站不再根据浏览器设置自行切换语言。",
    },
    points: [
      {
        en: "A first visit to an English page stays in English; the language you pick, or the language page you open, is remembered for next time.",
        zh: "首次访问英文页面时保持英文；你选择的语言，或你打开的语言版页面，会被记住并用于下次访问。",
      },
    ],
  },
  {
    id: "hide-status-page-branding",
    date: "2026-10-12",
    edition: "community",
    title: { en: "Hide OpenUptime branding", zh: "隐藏 OpenUptime 品牌标识" },
    summary: {
      en: "A status page can now drop the OpenUptime mark and “Powered by” line and show your own logo instead.",
      zh: "状态页现在可以去掉 OpenUptime 标志和“技术支持”字样，改为显示你自己的 Logo。",
    },
    points: [
      {
        en: "Turn on “Hide OpenUptime branding” in the Branding card of a status page.",
        zh: "在状态页的“品牌”卡片里打开“隐藏 OpenUptime 品牌标识”。",
      },
      {
        en: "If the page has a website link, its header shows that website’s logo, fetched from favicon.im; without a link it shows the title only.",
        zh: "页面设置了网站链接时，页眉显示该网站的 Logo（取自 favicon.im）；没有链接则只显示标题。",
      },
      {
        en: "Confirmation and incident emails to subscribers then go out under the page title instead of OpenUptime.",
        zh: "订阅者收到的确认邮件和事件通知邮件，也会以状态页标题而不是 OpenUptime 的名义发出。",
      },
      {
        en: "The option is also available through the API and MCP as hideBranding.",
        zh: "该选项也可通过 API 和 MCP 的 hideBranding 字段设置。",
      },
    ],
    cloud: {
      en: "On the hosted service this is included in the Team plan only. If a workspace moves to another plan, its pages show OpenUptime branding again and your setting is kept.",
      zh: "托管服务中仅 Team 套餐包含此功能。工作区降级后，页面会重新显示 OpenUptime 品牌标识，你的设置会保留。",
    },
    link: { href: "/docs/api", label: { en: "Read the API docs", zh: "阅读 API 文档" } },
  },
  {
    id: "install-as-app",
    date: "2026-10-12",
    edition: "community",
    title: { en: "Install the back office as an app", zh: "把后台安装为应用" },
    summary: {
      en: "OpenUptime can be installed from the browser, and an open tab tells you when a new version is ready.",
      zh: "可以从浏览器把 OpenUptime 安装成应用；有新版本时，已打开的页面会提示你刷新。",
    },
    points: [
      {
        en: "Use “Install” in your browser to get OpenUptime in its own window, with an icon on your desktop or home screen.",
        zh: "在浏览器中选择「安装」，即可在独立窗口中使用 OpenUptime，并在桌面或主屏幕上留下图标。",
      },
      {
        en: "An open tab checks for a new version every 6 hours and offers a Refresh button when there is one.",
        zh: "已打开的页面每 6 小时检查一次新版本，有更新时会提示并提供「刷新」按钮。",
      },
      {
        en: "The app's own files are downloaded in the background when a new version is found, so refreshing is quick and the app shell still opens without a network.",
        zh: "发现新版本时，应用自身的文件会在后台提前下载，刷新后很快就能打开；没有网络时应用外壳也能打开。",
      },
      {
        en: "Nothing from the API is stored on your device: monitor data and sessions always come from the server.",
        zh: "API 数据不会缓存在设备上：监控数据和登录状态始终来自服务器。",
      },
    ],
  },
  {
    id: "multi-region-checks",
    date: "2026-10-12",
    edition: "community",
    title: { en: "Check from several regions", zh: "多区域检测" },
    summary: {
      en: "A monitor can be checked from more than one place, so a bad route does not look like your site being down.",
      zh: "一个监控项可以从多个地区发起检测，某条线路出问题时不会被误判为站点宕机。",
    },
    points: [
      {
        en: "Pick regions per HTTP or TCP monitor. A run fails when most of the regions that answered failed; a probe that cannot be reached is left out of the vote.",
        zh: "为 HTTP 或 TCP 监控项选择检测地区。多数已应答地区失败才判定本次失败；无法连通的探针不参与投票。",
      },
      {
        en: "Probes run as a Docker image, a plain Node server or on Vercel, and there is a new Multi-region checks docs page.",
        zh: "探针可作为 Docker 镜像、Node 服务或在 Vercel 上运行，并新增了「多区域检测」文档页。",
      },
      {
        en: "The monitor page shows one multi-region check as one run, with uptime and latency for each region.",
        zh: "监控详情页把一次多区域检测显示为一次运行，并给出各地区的可用率与延迟。",
      },
      {
        en: "With no plan there is no limit on regions per monitor.",
        zh: "没有套餐限制时，每个监控项可使用的地区数量不设上限。",
      },
    ],
    cloud: {
      en: "Five hosted regions: us-east, us-west, eu-central, ap-southeast and ap-northeast. Free checks from one region, Lite and Starter from up to three, Team from up to five. Each region counts as one check.",
      zh: "托管 5 个地区：us-east、us-west、eu-central、ap-southeast、ap-northeast。Free 可选 1 个，Lite 与 Starter 最多 3 个，Team 最多 5 个。每个地区计 1 次检测。",
    },
    link: { href: "/docs/regions", label: { en: "Read the multi-region docs", zh: "阅读多区域检测文档" } },
  },
  {
    id: "security-hardening",
    date: "2026-10-11",
    edition: "community",
    title: { en: "Security hardening", zh: "安全加固" },
    summary: {
      en: "A pass over the API ahead of the open-source release.",
      zh: "开源发布前对 API 做的一轮安全加固。",
    },
    points: [
      { en: "Private and internal check targets are refused by default.", zh: "默认拒绝检测私有网络与内部地址。" },
      {
        en: "Channel credentials and monitor headers are hidden from people who cannot manage them.",
        zh: "通知渠道的凭据与监控项请求头，对无管理权限的成员隐藏。",
      },
      {
        en: "Sign-in and sign-up endpoints are rate limited, and email sign-up can use Cloudflare Turnstile.",
        zh: "登录与注册接口增加频率限制，邮箱注册可启用 Cloudflare Turnstile。",
      },
      { en: "Destructive and configuration changes need an owner or admin.", zh: "删除与配置类操作需要所有者或管理员权限。" },
      {
        en: "At most one automatic incident is open per monitor and kind, and each incident is resolved once.",
        zh: "每个监控项的每种事件类型最多同时存在一个自动事件，且每个事件只会被恢复一次。",
      },
    ],
  },
  {
    id: "open-source-release",
    date: "2026-10-11",
    edition: "community",
    title: { en: "Open-source release", zh: "开源发布" },
    summary: {
      en: "OpenUptime is MIT licensed and runs without limits on your own infrastructure.",
      zh: "OpenUptime 以 MIT 协议开源，可在你自己的基础设施上无限制运行。",
    },
    points: [
      {
        en: "One Edition interface decides what a workspace may use; the community edition is unmetered.",
        zh: "通过统一的 Edition 接口决定工作区可用的额度；社区版不计量、不设限。",
      },
      {
        en: "README, a docs index, and self-host guides for Cloudflare and Docker.",
        zh: "新增 README、文档索引，以及 Cloudflare 与 Docker 的自托管指南。",
      },
    ],
    link: { href: "/docs/self-host", label: { en: "Self-host guide", zh: "自托管指南" } },
  },
  {
    id: "workspace-switching",
    date: "2026-10-11",
    edition: "community",
    title: { en: "Smaller improvements", zh: "细节改进" },
    summary: { en: "Fixes and polish around the app.", zh: "应用内的若干修复与打磨。" },
    points: [
      { en: "Switch workspace or project without reloading the page.", zh: "切换工作区或项目时不再刷新页面。" },
      { en: "MCP sign-in no longer fails when a token is refreshed.", zh: "修复 MCP 授权在刷新令牌时失败的问题。" },
    ],
  },
];
