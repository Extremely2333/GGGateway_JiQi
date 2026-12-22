'use strict';
// Embedded tutorial content for the desktop renderer (generated from the shared tutorial source).
window.GG_TUTORIAL = {
  "intro": "这份教程写给第一次接触 GGGateway_JiQi 的人：先讲清楚大家最关心的额度规则，再讲怎么把子 Key 分给朋友、各个页面怎么用、Cloudflare Tunnel 怎么搭、客户端怎么接，以及各端安装包去哪里找。**点击任意章节标题即可展开或收起**，文中蓝色带下划线的网址都可以直接点击，会在系统浏览器中打开。",
  "sections": [
    {
      "title": "1. 先搞懂：额度怎么算？哪些报错不耗额度？",
      "blocks": [
        {
          "type": "p",
          "text": "**一句话记住：只有真正发给了 Google AI Studio、并且上游开始处理或生成的请求，才可能消耗你 Google 账号的额度。** 本机网关在“门口”直接拦下来的报错，根本不会去请求上游，所以不消耗账号额度。"
        },
        {
          "type": "p",
          "text": "另外要分清两本账：**Google 账号额度**是上游按输入/输出 tokens 扣的；**分享 Key 的“总次数”**是我们本地记的，每发起一次调用就扣 1 次，无论成功、失败、上游报错还是取消都会计入；只有在发出前被本地权限、速率或输入上下文检查拦下的请求不扣。两本账互不替代：分享 Key 次数给得再多，也不会让 Google 账号额度变多。"
        },
        {
          "type": "p",
          "text": "**通常不会消耗账号额度的报错（本地就拒绝，或根本没开始生成）：**"
        },
        {
          "type": "list",
          "items": [
            "**401 Invalid API key / 无效密钥**：本地鉴权失败，没发上游。",
            "**403 分享 Key 已停用 / 已过期 / 次数用完 / 未授权使用某个模型**：本地权限检查拦下。",
            "**403 等级不够或付费专属模型限制**：例如试用账号调用只允许正式 Pro / Ultra 的模型，本地调度直接拒绝。",
            "**400 输入上下文过长**：超过分享 Key 设置的输入上限，本地直接拒绝（不请求上游、不扣分享 Key 次数）。",
            "**429 分享 Key 请求过于频繁**：本地每分钟速率限制，响应里通常带 Retry-After。",
            "**400 JSON 格式错误 / 缺少消息 / 不支持的请求格式**：本地解析或转换阶段失败。",
            "**404 Unknown model 未知模型**、**503 本地服务启动中 / 已停止 / 上游调用已暂停 / 没有可用授权账号**：还没开始向上游要结果。",
            "**网络或 Tunnel 在到达上游前就断了**：例如手机系统时间不对导致 TLS 握手失败、代理干扰、隧道没连上。",
            "**补发（回放）命中**：直接返回之前保存的成功响应，不请求上游，也不消耗额度。"
          ]
        },
        {
          "type": "p",
          "text": "**通常会消耗或可能已经消耗账号额度的情况：**"
        },
        {
          "type": "list",
          "items": [
            "**正常生成成功**：无论流式还是非流式，输入 tokens、输出 tokens、思考（thinking）tokens 都会按上游规则计入当天额度。",
            "**长回答自动续写**：一轮没生成完，程序会自动再发一轮继续写；每一轮都会消耗额度。",
            "**已经开始生成后，客户端中途取消或断线**：分享 Key 已发起的调用仍会扣 1 次，上游也可能按实际生成的部分扣账号额度。",
            "**上游返回 429 额度用尽 / 每日上限**：说明账号本周期额度已经被限制，不是本地错误；可以等太平洋时间零点（或额度重置时间）或换账号。"
          ]
        },
        {
          "type": "p",
          "text": "**那上游报错到底算不算？** 如果请求已经发到 Google，但上游在生成前就返回 Cookie 失效（401/403）、参数不合法（400）等错误，一般不会按生成内容扣额度；不过频繁发送失败请求可能触发风控，所以不要拿报错接口反复刷。"
        },
        {
          "type": "note",
          "text": "最稳妥的判断方法：看「调用记录」里的状态和 HTTP 状态码，再看「运行日志」。本地拦截的失败不会出现上游签名/上游请求阶段日志；如果日志里出现上游请求、收到响应头或 UpstreamNet 失败阶段，就说明请求已经出门了。"
        }
      ]
    },
    {
      "title": "2. 怎么把子 Key（分享 Key）分给别人",
      "blocks": [
        {
          "type": "p",
          "text": "管理员主 API Key 相当于“总钥匙”，不要随便发人。给别人用请创建**分享 Key**（子 Key），可以单独限制次数、有效期、速率、模型、账号、等级和输入上下文。"
        },
        {
          "type": "steps",
          "items": [
            "打开入口：桌面版点左侧「分享 Key」；手机 / 平板版进入「设置 → Key（分享 Key）」。",
            "点击「新建分享 Key」，先填一个好认的**名称**（例如“给小明”“测试机”）。",
            "按需要设置限制：**次数上限**（留空/关闭开关 = 不限）、**每分钟请求上限**（防刷）、**有效期**（可快捷选 1 小时 / 1 天 / 7 天 / 30 天或永久）。",
            "设置**账号权限**：全部账号、按等级（Free / ProTrial / Pro / UltraTrial / Ultra），或只允许指定账号。不想让人用掉主力账号就只勾选特定等级或账号。",
            "设置**模型权限**：默认全部模型；也可以只勾选允许的模型（勾选基础模型会自动包含它的思考等级变体，如 -low / -high）。",
            "设置**输入上下文上限**（可选，详见下一节）：超过这个估算 tokens 数的请求会直接被本地拒绝，不请求上游、不扣次数。",
            "按需关闭「保存请求与响应」：关闭后这个 Key 的请求只保留调用记录和用量统计，不保存明文报文，既省空间也保护对方隐私。",
            "点击创建 / 保存，复制生成的 `JiQi-` 开头 Key。把 **Key + Base URL** 一起发给对方即可。"
          ]
        },
        {
          "type": "p",
          "text": "对方拿到后这样填：OpenAI 兼容客户端填 `http://127.0.0.1:18080/v1`（局域网用电脑/手机的局域网 IP；公网用 Cloudflare Tunnel 的 `https://api.你的域名/v1`），API Key 填分享 Key。Gemini 原生协议 Base URL 不带 `/v1`。"
        },
        {
          "type": "note",
          "text": "管理技巧：怀疑泄露就点「重新生成」让旧 Key 立即失效；暂时不用可以「停用」；想重新给次数就「重置次数」；不用了就「删除」。需要每天自动恢复次数或自动换新 Key，可在编辑页打开「每天定时自动刷新」（默认 16:00，到点清零已使用次数，可选同时换成全新 Key；已过期或已停用的 Key 不会刷新，到点时若应用未运行会在下次打开时补执行一次）。分享 Key 只能调用接口，不能进 App 改设置。"
        }
      ]
    },
    {
      "title": "3. 输入上下文上限怎么用",
      "blocks": [
        {
          "type": "p",
          "text": "每个分享 Key 都可以单独设置**输入上下文上限**（单位：估算 tokens）。它限制的是“这次请求发给模型的输入有多长”，包括系统提示词、历史对话、当前提问、工具定义和图片/文件；**不包含**模型即将生成的回答长度。"
        },
        {
          "type": "p",
          "text": "**怎么计数？** 因为各平台没有内置同款官方分词器，这里用一套四端一致的估算规则："
        },
        {
          "type": "list",
          "items": [
            "中文、日文、韩文、全角符号、emoji：约 **1 个字符 = 1 token**。",
            "英文、数字、半角符号：约 **4 个字符 = 1 token**（不足 4 个按 1 token 向上取整）。",
            "图片 / 文件附件（inlineData、fileData）：每份按 **258 tokens** 估算。",
            "工具（function）定义、工具调用参数和工具返回内容也计入。"
          ]
        },
        {
          "type": "p",
          "text": "**超过上限会怎样？** 请求在本地就被拒绝，返回 HTTP 400 和「输入上下文过长：估算约 X tokens，超过该分享 Key 的上限 Y tokens（未请求上游，不消耗额度）」；不会请求上游，不消耗 Google 账号额度，也不扣分享 Key 的调用次数。留空 / 关闭开关表示不限制。"
        },
        {
          "type": "note",
          "text": "小提示：估算值只用于拦截超长请求，和 Google 账单里的真实 token 数会有少量偏差。想卡得很紧就把上限设得保守一点；遇到正常对话被误拦，适当调大上限即可。"
        }
      ]
    },
    {
      "title": "4. 程序功能怎么用（按页面速查）",
      "blocks": [
        {
          "type": "p",
          "text": "**概览**：看服务运行状态、Base URL / 局域网地址 / 公网地址、API Key、可用账号数、当前周期调用数、账号池和最近调用。右上角开关可启动/停止本地服务。本页还有「教程」入口。"
        },
        {
          "type": "p",
          "text": "**账号**：添加 Google AI Studio 账号（网页登录或 Cookie 导入）、启用/停用、调整调度顺序、查看账号等级与冷却状态、处理需要验证或登录失效的账号。账号越多、越健康，可用模型和额度越稳。"
        },
        {
          "type": "p",
          "text": "**模型与别名**：查看当前可用模型目录、搜索、复制模型 ID；点进某个模型可以设置**自定义名称（别名）**，客户端就能用你起的名字调用，但上游仍然请求原模型。别名同样支持思考等级后缀。"
        },
        {
          "type": "p",
          "text": "**分享 Key**：创建和管理子 Key，设置次数、速率、有效期、账号/等级/模型权限、是否保存报文、每天定时自动刷新和输入上下文上限。每发起一次调用扣 1 次（成功、失败或取消都计入，本地校验拦下的不扣）。"
        },
        {
          "type": "p",
          "text": "**额度**：按太平洋时间零点为一个周期统计每个账号/模型的调用次数、Token 消耗、剩余次数；可以设置自定义上限并导入/导出配置。"
        },
        {
          "type": "p",
          "text": "**调用记录**：按 Key 分组查看每次请求的模型、账号、状态、耗时、Token 和错误；支持搜索、复制请求 ID、查看详情。开启保存报文后，可以在详情里看明文或对成功响应点「补发」。"
        },
        {
          "type": "p",
          "text": "**原始报文**：需要先在「设置 → 请求与响应」打开保存开关，才会保存请求头、请求体、上游 wire 数据、上游响应和客户端响应；支持语法高亮、导出文件、按续写轮次导出。默认关闭以省空间。"
        },
        {
          "type": "p",
          "text": "**运行日志**：排障看这里，可按级别和分类筛选。网络失败会有阶段/耗时诊断（DNS、TCP、TLS、发送、等待响应头、接收等）。"
        },
        {
          "type": "p",
          "text": "**外观主题 / 自定义主题**：切换日间夜间，或分别自定义强调色、背景色、卡片色、文字色和背景图透明度。"
        },
        {
          "type": "p",
          "text": "**设置**：改端口、局域网访问、Cloudflare Tunnel、本地 API Key、上游签名模式、保活、原始报文总开关、数据保留、存储占用和关于信息。"
        },
        {
          "type": "p",
          "text": "**补发怎么用**：先开启保存请求与响应，并成功完成一次对话；到调用记录打开那条记录点「补发」。下一次协议和传输方式（流式/非流式）匹配的请求会直接返回这条保存的响应，不再请求上游、不耗额度；命中一次后自动失效，也可以手动取消。注意补发是按协议+传输方式匹配，不按模型匹配，别误伤正常请求。"
        }
      ]
    },
    {
      "title": "5. Cloudflare Tunnel 保姆级教程",
      "blocks": [
        {
          "type": "p",
          "text": "cloudflare教程（以下为手机 / 平板内置隧道教程；桌面端使用系统安装的 cloudflared 时，域名和 Public Hostname 的配置思路相同。）"
        },
        {
          "type": "p",
          "text": "**第一步：获取一个免费域名并托管到 Cloudflare**"
        },
        {
          "type": "steps",
          "items": [
            "注册 Cloudflare 账号：访问 [dash.cloudflare.com](https://dash.cloudflare.com) 注册并登录。",
            "获取免费域名：如果没有域名，可在 Cloudflare Domains 注册一个便宜的 .xyz 域名（约 $0.83/年），或者使用其他注册商（如 Freenom 等）获取免费域名。",
            "将域名添加到 Cloudflare：在 Cloudflare 控制台点击 Add a Site，输入你的域名，选择 Free 套餐，按提示完成。",
            "修改 DNS 服务器：Cloudflare 会给你两个 Nameserver，去你的域名注册商后台，把域名的 DNS 服务器改成 Cloudflare 提供的这两个，等待生效（通常几分钟到几小时）。"
          ]
        },
        {
          "type": "p",
          "text": "**第二步：创建 Cloudflare Tunnel 并获取 Token**"
        },
        {
          "type": "steps",
          "items": [
            "登录 Cloudflare 控制台，进入 Zero Trust（首次使用可能需要绑卡验证身份，免费，不会扣费）：[one.dash.cloudflare.com](https://one.dash.cloudflare.com)。",
            "依次点击 Networks → Tunnels → Create a Tunnel，选择 Cloudflared 类型。",
            "给隧道起个名字（比如 gggateway），点击保存。",
            "在隧道详情页的 Overview 标签下，找到 Tunnel token 卡片，点击复制一长串以 eyJ 开头的字符串，这就是你的 Tunnel Token，妥善保存。"
          ]
        },
        {
          "type": "p",
          "text": "**第三步：在手机/平板上安装并配置 GGGateway_JiQi**"
        },
        {
          "type": "steps",
          "items": [
            "下载安装：前往 [GitHub Releases 页面](https://github.com/Extremely2333/GGGateway_JiQi/releases)。Android 下载 GGGateway-JiQi-v*.apk（需 Android 10 及以上）；iOS/iPadOS 下载 GGGateway-JiQi-iOS-v*.ipa（需 iOS 17.0 及以上，通过 TrollStore、AltStore 或自签工具安装）。",
            "登录账号：打开 App，进入「账号」页面，用 Google AI Studio 网页登录态完成登录。",
            "配置 Tunnel：在 App 中找到 Cloudflare Tunnel 相关设置，把刚才复制的 Tunnel Token 粘贴进去，启用隧道功能。",
            "确认端口：默认本地端口是 18080，可在「设置」中查看或修改。"
          ]
        },
        {
          "type": "note",
          "text": "⚠️ 注意：手机 / 平板 App 内置了 Cloudflare Tunnel 支持，你不需要在手机上额外安装 cloudflared 命令行工具。桌面端则使用本机已安装的 cloudflared，按软件里的隧道设置填入 Token 即可。"
        },
        {
          "type": "p",
          "text": "**第四步：在 Cloudflare 添加公网路由（Public Hostname）**"
        },
        {
          "type": "steps",
          "items": [
            "回到 Cloudflare 控制台的 Tunnel 详情页，点击 Public Hostname（或“已发布的应用程序路由”）选项卡，点击 Add a public hostname。",
            "填写以下内容：Subdomain（子域名）比如 api（最终地址为 api.你的域名.com）；Domain（域名）选择你托管到 Cloudflare 的域名；Service Type（服务类型）选择 HTTP；URL（本地地址）填 http://127.0.0.1:18080（如果 App 端口改过，填实际端口）。",
            "点击保存，Cloudflare 会自动为你创建 DNS 记录并配置好 HTTPS 证书。"
          ]
        },
        {
          "type": "p",
          "text": "**第五步：在客户端调用 API**"
        },
        {
          "type": "steps",
          "items": [
            "获取 API Key：在 GGGateway_JiQi App 的「设置 → Key」中找到管理员主 API Key（或创建分享 Key）。",
            "配置客户端 Base URL：OpenAI 协议填 https://api.你的域名.com/v1；Gemini 原生协议填 https://api.你的域名.com。",
            "鉴权方式：在客户端请求头中加上 Authorization: Bearer 你的API Key，或用 x-api-key / x-goog-api-key，也支持 ?key= 查询参数。",
            "模型 ID：默认带 pg- 前缀，可在 GET /v1/models（OpenAI）或 GET /v1beta/models（Gemini）中查看。"
          ]
        },
        {
          "type": "p",
          "text": "**⚠️ 关键注意事项（务必阅读）**"
        },
        {
          "type": "list",
          "items": [
            "**必须使用流式（Stream）模式**：Cloudflare Tunnel 对非流式请求有 125 秒超时限制，超时后会直接断开连接。调用时一定要在客户端开启 stream: true，否则长回复会被中断。",
            "**检查系统时间**：手机/平板的系统时间必须准确（开启自动同步），否则 TLS 握手会失败，隧道无法连通。",
            "**代理软件设置**：如果你在手机上同时开了 v2rayNG / Clash 等代理，务必开启“流量探测（Sniffing）”；开启“仅用于路由（routeOnly）”；在“跳过探测域名”中加入 h2.cftunnel.com 和 cftunnel.com，避免代理软件干扰隧道握手。",
            "**安全提醒**：把 API 暴露到公网后，请使用强 API Key，必要时在分享 Key 中限制调用次数、有效期、输入上下文和模型权限。"
          ]
        },
        {
          "type": "p",
          "text": "按照以上步骤操作后，你的 GGGateway_JiQi 就可以在任意地方通过 https://api.你的域名.com 调用了。"
        }
      ]
    },
    {
      "title": "6. 客户端怎么接入（OpenAI / Gemini）",
      "blocks": [
        {
          "type": "p",
          "text": "**本机最简地址**（默认端口 18080）：OpenAI 兼容协议 Base URL 填 `http://127.0.0.1:18080/v1`；Gemini 原生协议填 `http://127.0.0.1:18080`。局域网访问时把 127.0.0.1 换成运行网关那台电脑/手机的局域网 IP，并先在设置里开启局域网访问、设置非空 API Key。"
        },
        {
          "type": "p",
          "text": "**鉴权**：支持 `Authorization: Bearer 你的Key`、`x-api-key: 你的Key`、`x-goog-api-key: 你的Key`，以及 `?key=你的Key`。把分享 Key 发给别人时，对方用分享 Key 即可。"
        },
        {
          "type": "p",
          "text": "**模型 ID**：在「模型与别名」或 `/v1/models`、`/v1beta/models` 里复制，默认带 `pg-` 前缀；如果改过别名，就用别名调用。思考等级可以加后缀，例如 `-minimal`、`-low`、`-medium`、`-high`，具体以模型目录显示为准。"
        },
        {
          "type": "p",
          "text": "**常用客户端**：Cherry Studio、Chatbox、NextChat、Open WebUI 等选择“OpenAI 兼容 / OpenAI API”，填 Base URL、API Key 和模型 ID 即可；如果客户端支持 Gemini 原生协议，填 Gemini Base URL 也可以。手机端记得在系统里允许 App 后台运行/保活，否则锁屏后本地服务可能被系统杀掉。"
        },
        {
          "type": "p",
          "text": "**curl 测试示例（OpenAI 协议，流式）：**"
        },
        {
          "type": "code",
          "text": "curl http://127.0.0.1:18080/v1/chat/completions \\\n  -H \"Authorization: Bearer 你的Key\" \\\n  -H \"Content-Type: application/json\" \\\n  -d '{\"model\":\"pg-gemini-3.8-flash\",\"stream\":true,\"messages\":[{\"role\":\"user\",\"content\":\"你好\"}]}'"
        },
        {
          "type": "note",
          "text": "如果客户端不支持流式，直连公网 Cloudflare Tunnel 时长回答容易 125 秒断开；这类客户端更适合在本机/局域网内使用。"
        }
      ]
    },
    {
      "title": "7. 常见报错速查",
      "blocks": [
        {
          "type": "list",
          "items": [
            "**401 Invalid API key**：Key 填错、带了空格、或管理员更换/重新生成了 Key。检查客户端里填的是主 Key 还是分享 Key。",
            "**403 分享 Key 已停用 / 已过期 / 使用次数已用完**：到「分享 Key」页面启用、延长有效期或重置次数；或者新建一个 Key。",
            "**403 未授权使用模型 / 分享 Key 不能使用模型**：该 Key 的模型权限里没勾选这个模型，去编辑该 Key 勾选，或换允许的模型。",
            "**403 等级不够 / 此模型需要付费 Pro 或 Ultra 账号**：当前可用账号的等级不满足模型要求。试用账号（ProTrial / UltraTrial）不能调用只限正式付费的模型。",
            "**400 输入上下文过长**：请求内容超过该分享 Key 的输入上限。删减历史消息/附件，或让管理员调大该 Key 的上限。",
            "**429 分享 Key 请求过于频繁**：触发了该 Key 的每分钟速率限制，等几秒再试；响应头 Retry-After 会告诉你要等多久。",
            "**429 所有可用账号都在冷却中 / 额度用尽**：账号池暂时没有可用额度或被 Google 限流，换账号、等冷却结束，或到「额度」页检查。",
            "**503 本地服务正在启动 / 已停止 / 上游调用已暂停 / 没有可用授权账号**：确认服务已开启；暂停时到概览或账号页恢复；没有可用账号时检查账号登录态和 Key 的账号权限。",
            "**请求超时、断流、TLS 握手失败**：检查手机系统时间、代理规则、Tunnel 是否在线；公网务必开启流式。"
          ]
        }
      ]
    },
    {
      "title": "8. 各端安装包在哪找 & 怎么更新",
      "blocks": [
        {
          "type": "p",
          "text": "统一发布入口：**[GitHub Releases](https://github.com/Extremely2333/GGGateway_JiQi/releases)**（仓库主页：[Extremely2333/GGGateway_JiQi](https://github.com/Extremely2333/GGGateway_JiQi)）。打开页面后按文件名选择对应平台："
        },
        {
          "type": "list",
          "items": [
            "**Android**：下载 `GGGateway-JiQi-v*.apk`（Android 10 及以上）。",
            "**iOS / iPadOS**：下载 `GGGateway-JiQi-iOS-v*.ipa`（iOS 17.0 及以上，通过 TrollStore、AltStore 或自签工具安装）。",
            "**Windows / Linux 桌面版**：在 Releases 中查看桌面端安装包/便携版或 Linux 源码包；如果暂时没有对应文件，说明该端还没发布，请等待更新或从仓库源码构建。",
            "**原版参考**：原项目 [GoldenglowMeow/GGGateway](https://github.com/GoldenglowMeow/GGGateway)。"
          ]
        },
        {
          "type": "p",
          "text": "四端功能尽量保持同步：桌面版（Windows / Linux 共用同一套代码）、Android、iOS 的分享 Key、输入上下文上限、教程等更新会一起补齐。升级 App 一般不会清除已有账号、Key 和设置；重要配置建议先在设置里导出备份。"
        },
        {
          "type": "note",
          "text": "iOS 更新后如果打不开，通常是签名失效，需要重新用自签工具签名安装；Android 覆盖安装即可，尽量不要卸载重装以免丢失本地配置。"
        }
      ]
    },
    {
      "title": "9. 数据安全、隐私与备份",
      "blocks": [
        {
          "type": "list",
          "items": [
            "**不要把管理员主 API Key 发人**：给别人用请创建分享 Key，并限制模型、次数、有效期和输入上下文。",
            "**公网暴露三件套**：强 API Key + 分享 Key 限制 + 必须流式；不用时关掉隧道或停用 Key。",
            "**按 Key 关闭报文保存**：把 Key 分给他人时，可在编辑该 Key 时关闭「保存请求与响应」，这样不会把对方的对话内容落到你的原始报文里。",
            "**Cookie / 登录态等于账号控制权**：不要导出或发给不可信的人；导入陌生 Cookie 前想清楚风险。",
            "**数据位置**：桌面版数据在数据目录（设置/关于页可查看和打开），手机端在 App 私有目录；重要配置和额度设置可用内置导出功能备份。",
            "**定期清理**：原始报文和调用记录会占空间，可在设置里查看存储占用并按需清空；清空原始报文会同时取消已经准备好的补发。"
          ]
        }
      ]
    },
    {
      "title": "10. 进阶：长对话、思考、工具调用与补发",
      "blocks": [
        {
          "type": "list",
          "items": [
            "**长回答**：长输出会自动续写，续写会按轮次消耗额度；在调用记录/原始报文里可以按续写轮次查看和导出。",
            "**思考等级**：模型 ID 加后缀或使用客户端参数控制思考强度；思考 tokens 也算输出/额度的一部分，简单问题用低等级更省。",
            "**工具调用 / 函数调用**：OpenAI tools 与 Gemini functionDeclarations 都会转换成上游格式；工具定义和工具返回内容会计入输入上下文估算。",
            "**补发**：适合客户端调试或临时兜底；命中后不请求上游、不耗额度。因为按协议+流式/非流式匹配而不按模型匹配，用之前确认下一次调用就是那条要补发的请求，用完记得确认已自动失效。",
            "**多账号调度**：粘性 / 轮询可切换；某个账号冷却或额度用尽会自动尝试其他账号（前提是分享 Key 的账号权限允许）。",
            "**排查顺序**：先看调用记录的状态码和错误信息 → 看运行日志的 UpstreamNet 阶段 → 再看原始报文（需提前开启保存）。"
          ]
        }
      ]
    }
  ]
};
