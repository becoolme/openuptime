export type L = { en: string; zh: string };
export type MonitorTemplateGuide = {
  id: string;
  behavior: L;
  proves: L;
  setup: { en: string[]; zh: string[] };
  permissions: L;
  network: L;
};

const l = (en: string, zh: string): L => ({ en, zh });

/** Bilingual setup guides keyed by the stable template id. Keep these next to the catalog so docs and tests cannot drift apart. */
export const MONITOR_TEMPLATE_GUIDES: MonitorTemplateGuide[] = [
  {
    id: "openuptime-readiness",
    behavior: l("This template sends one GET to /api/ready. It does not sign in, create data or call the REST API beyond that readiness endpoint.", "此模板只向 /api/ready 发送一次 GET，不会登录、创建数据，也不会调用其他 REST API。"),
    proves: l("A passing check means /api/ready answered with ok=true: the application process is serving requests and its readiness dependencies report ready. It does not prove that every monitor or alert channel is healthy.", "检查通过表示 /api/ready 返回 ok=true：应用进程能够处理请求，且就绪依赖报告正常。它不证明每个监控或告警渠道都健康。"),
    setup: {
      en: [
        "Enter the installation's /api/ready address. The default watches the public hosted service; replace it for another installation.",
        "Leave authentication empty unless a reverse proxy requires it; add only the proxy credential as a header in the editable draft.",
        "Review the project, interval and alert channels, then create the monitor explicitly.",
      ],
      zh: [
        "填写实例的 /api/ready 地址。默认监控公开托管服务，监控其他实例时请替换。",
        "只有反向代理要求认证时才添加认证；在可编辑草稿中只把代理所需凭据放入请求头。",
        "检查项目、检测间隔和告警渠道，然后明确点击创建监控。",
      ],
    },
    permissions: l("/api/ready itself needs no OpenUptime credential. If the site sits behind a reverse proxy or SSO, the check needs only the credential or network rule required to pass that layer.", "/api/ready 本身不需要 OpenUptime 凭据。如果站点位于反向代理或 SSO 之后，检查只需能通过该层的最小凭据或网络规则。"),
    network: l("The checker must reach the same HTTP(S) address that users or the load balancer use. For an internal install, use a checker inside that network; private addresses are refused unless the deployment allows them or an approved private probe is used.", "检测端必须能访问用户或负载均衡器使用的同一个 HTTP(S) 地址。内部实例需要在同一网络内检测；除非部署明确允许私有地址，或选择已批准的私有探针，否则私有地址会被拒绝。"),
  },
  {
    id: "spring-boot-actuator-health",
    behavior: l("This template sends one GET to the Actuator health endpoint. It does not invoke application endpoints, Jolokia or shutdown actions, and it trusts only the status field documented here.", "此模板只向 Actuator 健康端点发送一次 GET，不会调用应用接口、Jolokia 或 shutdown 操作，只依据这里说明的 status 字段判断。"),
    proves: l("A passing check means the application answers its Actuator health endpoint and the aggregate status is UP. A DOWN, OUT_OF_SERVICE, missing or malformed status fails even when the HTTP status is still 200.", "检查通过表示应用能应答 Actuator 健康端点，且聚合状态为 UP。即使 HTTP 状态仍是 200，DOWN、OUT_OF_SERVICE、缺失或格式错误的 status 都会判定失败。"),
    setup: {
      en: [
        "Enter the full Actuator health URL, usually the application base URL plus /actuator/health.",
        "Expose the health actuator endpoint in the application and provide a bearer token if Spring Security protects it.",
        "Create the monitor only after choosing the intended project and alert channels.",
      ],
      zh: [
        "填写完整的 Actuator 健康地址，通常是应用基础地址加 /actuator/health。",
        "在应用中暴露 health actuator 端点；如果 Spring Security 保护该端点，请提供 Bearer 令牌。",
        "确认目标项目和告警渠道后，再明确创建监控。",
      ],
    },
    permissions: l("The health endpoint must be enabled and exposed. If it is secured, use a credential allowed only to read the health endpoint; detailed health may need additional Spring Boot configuration, but the aggregate status checked here does not.", "必须启用并暴露 health 端点。如果端点受保护，请使用只允许读取健康端点的凭据；详细健康信息可能需要额外的 Spring Boot 配置，但这里检查的聚合 status 不需要。"),
    network: l("Spring Boot services are often internal. Run the check from a network that can reach the service and its trusted TLS certificate; private targets need an allowing self-hosted deployment or an approved private probe.", "Spring Boot 服务通常位于内部网络。请从能访问该服务并信任其 TLS 证书的网络发起检测；私有目标需要允许私有地址的自托管部署或已批准的私有探针。"),
  },
  {
    id: "ollama-version",
    behavior: l("This template sends one GET to /api/version. It does not pull, load or run a model and never sends an inference request.", "此模板只向 /api/version 发送一次 GET，不会拉取、加载或运行模型，也绝不会发送推理请求。"),
    proves: l("A passing check means the Ollama API is reachable and returns a version field. When version change notice is enabled, the first valid answer sets the baseline and a different version value sends a field-change notice without marking the service down.", "检查通过表示 Ollama API 可达并返回 version 字段。启用版本变化提醒后，第一次有效响应建立基准，版本值变化会发送字段变化提醒，而不会把服务判定为故障。"),
    setup: {
      en: [
        "Enter the Ollama base URL, usually http://127.0.0.1:11434 or the private host and port where the API listens.",
        "Keep Version change notice enabled when upgrades should be noticed, or turn it off before preparing the draft.",
        "If Ollama sits behind an authenticating proxy, provide that proxy token; then review the project and create the monitor explicitly.",
      ],
      zh: [
        "填写 Ollama 基础地址，通常是 http://127.0.0.1:11434 或 API 实际监听的内网主机和端口。",
        "如果希望感知升级，保持启用版本变化提醒；不需要则先关闭再生成草稿。",
        "如果 Ollama 位于认证代理之后，请提供代理令牌；检查项目后明确创建监控。",
      ],
    },
    permissions: l("The Ollama API itself commonly has no authentication, so the important control is network restriction. If you put it behind a proxy, use the least-privilege credential that can read the version endpoint.", "Ollama API 本身通常没有认证，因此关键控制是限制网络访问。如果放在代理之后，请使用仅能读取版本端点的最小权限凭据。"),
    network: l("Ollama usually listens on localhost or a private network. The checker must run where that address is reachable; private targets are refused by default unless the deployment allows them or an approved private probe is selected. Do not expose Ollama publicly just for monitoring.", "Ollama 通常监听 localhost 或内网。检测端必须位于能访问该地址的网络中；默认情况下私有目标会被拒绝，除非部署允许或选择已批准的私有探针。不要为了监控而把 Ollama 暴露到公网。"),
  },
  {
    id: "openai-compatible-models",
    behavior: l("This template sends one authenticated GET to the model-list endpoint. It never posts to chat, completion, embedding or other inference endpoints, so it is list-only; the provider may still log or meter the model-list request.", "此模板只向模型列表端点发送一次带认证的 GET，绝不会向聊天、补全、嵌入或其他推理端点发送 POST，因此属于仅列表检查；服务提供方仍可能记录或计量这次模型列表请求。"),
    proves: l("A passing check means the service accepts the credential and returns an OpenAI-compatible model list object. It proves model listing works; it deliberately does not prove that inference quality, latency or billing for a generation endpoint is healthy.", "检查通过表示服务接受该凭据，并返回兼容 OpenAI 的模型列表对象。它证明模型列表可用；有意不证明推理质量、延迟或生成接口计费是否正常。"),
    setup: {
      en: [
        "Enter the OpenAI-compatible API base URL. Keep the public default or replace it with the compatible gateway's base path, usually ending in /v1.",
        "Provide a dedicated API key. The key is placed in the Authorization header of the draft and never goes into the URL.",
        "Review the project and channels, then create the monitor explicitly.",
      ],
      zh: [
        "填写 OpenAI 兼容 API 基础地址。可以保留公网默认值，或替换为兼容网关的基础路径，通常以 /v1 结尾。",
        "提供专用 API 密钥。密钥会写入草稿的 Authorization 请求头，绝不会进入 URL。",
        "检查项目和告警渠道，然后明确创建监控。",
      ],
    },
    permissions: l("Use a dedicated key that may list models and nothing more when the provider supports that restriction. Rotate it like any other stored credential and never paste it into the target URL.", "如果服务提供方支持权限限制，请使用只能列出模型的专用密钥。像其他保存的凭据一样定期轮换，绝不要把密钥放进目标 URL。"),
    network: l("The checker needs outbound HTTPS to the API endpoint. For an internal compatible gateway, use a checker inside its network or an approved private probe; do not expose a private inference service publicly.", "检测端需要通过出站 HTTPS 访问 API 端点。对于内部的兼容网关，请在其网络内检测或选择已批准的私有探针；不要为了监控而把私有推理服务暴露到公网。"),
  },
  {
    id: "elasticsearch-cluster-health",
    behavior: l("This template sends one GET to /_cluster/health. It does not read or write indexes, run searches or invoke machine-learning inference.", "此模板只向 /_cluster/health 发送一次 GET，不会读写索引、执行搜索或调用机器学习推理。"),
    proves: l("A passing check means a coordinating node is reachable, the credential is accepted and the cluster health status is green or yellow. Red fails. Yellow still passes because primary shards are available; change the assertion to require green if replica loss should alert.", "检查通过表示协调节点可达、凭据被接受，且集群健康状态为 green 或 yellow。red 会失败。yellow 仍会通过，因为主分片仍可用；如果副本缺失也应告警，可以把断言改为必须是 green。"),
    setup: {
      en: [
        "Enter the base URL of a coordinating or dedicated HTTP node; the template appends /_cluster/health.",
        "Provide the Base64-encoded API-key credential Elasticsearch expects, or change the Authorization header in the editable draft to the scheme your cluster uses.",
        "Decide whether yellow should pass and adjust the status assertion before creating the monitor.",
      ],
      zh: [
        "填写协调节点或专用 HTTP 节点的基础地址，模板会自动加上 /_cluster/health。",
        "提供 Elasticsearch 要求的 Base64 编码 API Key 凭据，或在可编辑草稿中按集群实际认证方式修改 Authorization 请求头。",
        "先决定 yellow 是否应视为通过并调整 status 断言，再创建监控。",
      ],
    },
    permissions: l("Use a dedicated Elasticsearch user or API key with the monitor cluster privilege or the narrowest equivalent that can read cluster health. Do not use a superuser for routine monitoring.", "请使用具有 monitor 集群权限（或能读取集群健康的最小等效权限）的专用 Elasticsearch 用户或 API 密钥，不要用超级用户做日常监控。"),
    network: l("Elasticsearch is normally private. The checker must reach the HTTP port and trust the cluster TLS certificate; use an approved private probe or a deployment allowed to reach private addresses.", "Elasticsearch 通常位于私有网络。检测端必须能访问 HTTP 端口并信任集群 TLS 证书；请使用已批准的私有探针，或使用允许访问私有地址的部署。"),
  },
  {
    id: "github-release-tag",
    behavior: l("This template sends one GET to the latest-release endpoint. It does not use webhooks, write to GitHub or download release assets.", "此模板只向最新 Release 端点发送一次 GET，不使用 Webhook、不写入 GitHub，也不下载 Release 附件。"),
    proves: l("A passing check means GitHub returns the repository's latest release and it has a tag_name. After the baseline is set, a changed tag sends a field-change notice without turning release monitoring into an outage.", "检查通过表示 GitHub 返回了仓库的最新 Release，并且其中包含 tag_name。建立基准后，标签变化会发送字段变化提醒，而不会把 Release 监控判定为故障。"),
    setup: {
      en: [
        "Enter the repository owner and repository name; the template builds the latest-release API URL.",
        "For a private repository or a higher rate limit, provide a token that can read that repository.",
        "Connect the alert channels that should receive the change notice; a webhook must opt in to the monitor.changed event. Then create the monitor explicitly.",
      ],
      zh: [
        "填写仓库所有者和仓库名称，模板会生成最新 Release 的 API 地址。",
        "如果是私有仓库或需要更高速率限制，请提供有权读取该仓库的令牌。",
        "连接应接收变化提醒的告警渠道；Webhook 必须明确选择 monitor.changed 事件。然后明确创建监控。",
      ],
    },
    permissions: l("Public repositories need no credential. For private repositories use the narrowest token with read access to repository contents and releases, and store it only in the Authorization header.", "公开仓库不需要凭据。私有仓库请使用权限最小、只读仓库内容和 Release 的令牌，并只保存在 Authorization 请求头中。"),
    network: l("The checker needs outbound HTTPS to api.github.com. For GitHub Enterprise, edit the target in the draft to use that installation's API host; the same public-target or private-target network rules apply.", "检测端需要通过出站 HTTPS 访问 api.github.com。使用 GitHub Enterprise 时，请在草稿中把目标改为该实例的 API 主机；同样的公网或私有目标网络规则仍然适用。"),
  },
  {
    id: "wordpress-rest-index",
    behavior: l("This template sends one GET to the REST API index. It does not read posts, create content or call individual plugin routes.", "此模板只向 REST API 索引发送一次 GET，不会读取文章、创建内容或调用具体插件路由。"),
    proves: l("A passing check means the site answers /wp-json/ with a REST API index containing the wp/v2 namespace and a route map. It proves the API index is available; it does not prove that every route or plugin endpoint works.", "检查通过表示站点能用包含 wp/v2 命名空间和路由表的 REST API 索引应答 /wp-json/。它证明 API 索引可用，但不证明每个路由或插件端点都正常。"),
    setup: {
      en: [
        "Enter the WordPress home URL; the template appends /wp-json/.",
        "If a security plugin or reverse proxy requires authentication for the index, add the matching credential as a header in the editable draft.",
        "Create the monitor only after reviewing the project and alert channels.",
      ],
      zh: [
        "填写 WordPress 站点地址，模板会自动加上 /wp-json/。",
        "如果安全插件或反向代理要求认证后才能访问索引，请在可编辑草稿的请求头中添加对应凭据。",
        "检查项目和告警渠道后，再明确创建监控。",
      ],
    },
    permissions: l("The REST index is normally public. If you protect it, use the least-privilege WordPress application password or proxy credential that can read it, and never place it in the URL.", "REST 索引通常是公开的。如果启用了保护，请使用仅能读取该索引的 WordPress 应用密码或代理凭据，且不要放入 URL。"),
    network: l("The checker must reach the public site through the same CDN or bot protection visitors use. Bot rules that block the check make the monitor fail; allow OpenUptime's verifiable check bot or monitor another representative endpoint. Intranet sites need private reachability.", "检测端必须通过访客使用的同一 CDN 或 Bot 防护访问站点。拦截检查的 Bot 规则会导致监控失败；可以放行 OpenUptime 可验证的检测机器人，或改监控其他有代表性的端点。内网站点需要私有网络可达性。"),
  },
  {
    id: "docker-registry-v2",
    behavior: l("This template sends one GET to /v2/. It does not list the catalog, pull manifests or blobs, or infer what images exist.", "此模板只向 /v2/ 发送一次 GET，不会列出 catalog、拉取 manifest 或 blob，也不会推断存在哪些镜像。"),
    proves: l("With the default expected status 401, a passing check means the registry requires authentication: /v2/ answers 401 with a Docker-shaped UNAUTHORIZED body. Anonymous 200, 403, 5xx and malformed challenges fail. If anonymous access is intentional, expect exactly 200 instead before saving.", "在默认期望状态码 401 下，检查通过表示 Registry 要求认证：/v2/ 返回 401 及符合 Docker 格式的 UNAUTHORIZED 响应。匿名 200、403、5xx 或格式错误的认证挑战都会失败。如果确实要允许匿名访问，请在保存前改为期望 200。"),
    setup: {
      en: [
        "Enter the registry base URL; the template appends /v2/.",
        "Keep Expected status at 401 when anonymous access should be impossible, or change it to 200 for an intentionally anonymous registry or an authenticated availability check.",
        "For authenticated availability, provide the registry bearer token and expect 200. Create the monitor explicitly in the intended project.",
      ],
      zh: [
        "填写 Registry 基础地址，模板会自动加上 /v2/。",
        "如果匿名访问应当不可能，期望状态码保持为 401；如果 Registry 有意允许匿名访问，或要验证认证后可用性，则改为 200。",
        "验证认证后可用性时，提供 Registry Bearer 令牌并期望 200。最后在目标项目中明确创建监控。",
      ],
    },
    permissions: l("Testing a 401 challenge needs no registry credential. Testing authenticated availability needs the narrowest registry account or token that can access the API; do not use an administrator account.", "测试 401 认证挑战不需要 Registry 凭据。测试认证后的可用性时，请使用能访问 API 的最小权限账号或令牌，不要使用管理员账号。"),
    network: l("Registries are often private or behind a reverse proxy. The checker must reach the same HTTPS endpoint and trust its certificate; use private reachability where needed and account for proxy authentication rules.", "Registry 通常位于私有网络或反向代理之后。检测端必须能访问同一个 HTTPS 端点并信任其证书；需要时使用私有网络可达能力，并注意代理自身的认证规则。"),
  },
  {
    id: "kubernetes-api-readiness",
    behavior: l("This template sends one GET to /readyz. It does not list or change Kubernetes objects, use the API credentials for resource reads or infer workload health.", "此模板只向 /readyz 发送一次 GET，不会列出或修改 Kubernetes 对象，也不会用 API 凭据读取资源或推断工作负载健康状况。"),
    proves: l("A passing check means the API server endpoint answers 200 and its readiness body is exactly ok. It proves the API server reports itself ready; it does not prove nodes, workloads or admission webhooks are healthy.", "检查通过表示 API 服务器端点返回 200，且就绪响应正文正好是 ok。它证明 API 服务器自报就绪，但不证明节点、工作负载或准入 Webhook 都健康。"),
    setup: {
      en: [
        "Enter the Kubernetes API server base URL; the template appends /readyz.",
        "If the endpoint requires authentication, provide a service-account token for the Bearer Authorization header.",
        "Review TLS trust, project and alert channels, then create the monitor explicitly.",
      ],
      zh: [
        "填写 Kubernetes API 服务器基础地址，模板会自动加上 /readyz。",
        "如果端点要求认证，请提供 Service Account 令牌作为 Bearer Authorization 请求头。",
        "检查 TLS 信任、项目和告警渠道，然后明确创建监控。",
      ],
    },
    permissions: l("Many clusters expose health endpoints without resource access, but policy varies. When authentication is required, use a dedicated service account bound only to get the non-resource URL /readyz.", "许多集群会开放健康端点而不授予资源访问权限，但具体策略因集群而异。如果需要认证，请使用专用 Service Account，只绑定对非资源路径 /readyz 的 get 权限。"),
    network: l("API servers are often reachable only inside a cluster or private network. Use a checker with that network reachability and trust for the API server certificate; private targets need an approved private probe or an allowing deployment.", "API 服务器通常只能在集群或私有网络内访问。请使用具备相应网络可达性并信任 API 服务器证书的检测端；私有目标需要已批准的私有探针或允许私有地址的部署。"),
  },
  {
    id: "mcp-server-discovery",
    behavior: l("By default this template is list-only: it initializes the server and lists tools. It makes no inference requests and never calls tools; repeated tool calls stay off unless you explicitly enable them after reviewing what the tool can do.", "默认情况下此模板仅做列表发现：初始化服务并列出工具。它不发送推理请求，也绝不调用工具；只有在你明确评估并开启后，才会进行周期性工具调用。"),
    proves: l("A passing check means the client can initialize the MCP server, negotiate a protocol version, list the complete tool catalog and find every required tool you entered. It does not prove those tools work when called.", "检查通过表示客户端能够初始化 MCP 服务、协商协议版本、列出完整工具目录，并找到你填写的每个必需工具。它不证明这些工具被调用时一定正常工作。"),
    setup: {
      en: [
        "Enter the server's MCP endpoint. Provide a bearer token when the server uses one, or configure OAuth in the editable draft.",
        "Enter exact tool names separated by commas or new lines when the server must provide them; leave the list empty for discovery-only monitoring.",
        "Keep repeated tool calls off for a list-only monitor. Enable them only for a safe, explicitly chosen tool and arguments, then create the monitor.",
      ],
      zh: [
        "填写服务器的 MCP 端点。服务器使用 Bearer 认证时提供令牌，或在可编辑草稿中配置 OAuth。",
        "如果服务器必须提供某些工具，请用逗号或换行分隔填写准确工具名；只做发现监控时可留空。",
        "仅做列表发现的监控应保持关闭周期工具调用。只有在工具与参数都安全且明确选择时才开启，然后创建监控。",
      ],
    },
    permissions: l("Use credentials allowed to initialize the server and list tools. Treat tool calls as a separate permission decision because they can cost money, write data or expose results.", "请使用允许初始化服务并列出工具的凭据。工具调用需要单独评估权限，因为调用可能产生费用、写入数据或暴露结果。"),
    network: l("The checker must reach the MCP endpoint. Private MCP servers need an approved private probe; OAuth also requires the central checker to reach the issuer metadata as described in the MCP monitor guide.", "检测端必须能访问 MCP 端点。私有 MCP 服务需要已批准的私有探针；使用 OAuth 时，中心检测端还需要能访问签发方元数据，具体要求见 MCP 监控指南。"),
  },
];

export const monitorTemplateGuideById = (id: string | null | undefined) => MONITOR_TEMPLATE_GUIDES.find((guide) => guide.id === id);
