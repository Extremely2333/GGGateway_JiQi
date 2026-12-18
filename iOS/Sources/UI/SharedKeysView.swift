import SwiftUI
import UIKit

struct SharedKeysView: View {
    @EnvironmentObject private var container: AppContainer
    @EnvironmentObject private var sharedKeys: SharedKeyStore
    @EnvironmentObject private var pool: WebViewSignerPool
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @State private var editorTarget: SharedKeyEditorTarget?
    @State private var toast: TransientMessage?

    private struct SharedKeyEditorTarget: Identifiable {
        let id = UUID()
        let keyID: String?
    }

    var body: some View {
        ScrollView {
            AdaptiveReadableContainer(maxWidth: 960) {
                VStack(alignment: .leading, spacing: 14) {
                    Text("分享 Key 仅能调用接口，总次数在请求成功后才扣减；失败不扣次数。所有 Key 共用本机账号额度。")
                        .font(.footnote)
                        .foregroundStyle(AppTheme.textSecondary)
                        .padding(.horizontal, 2)

                    if sharedKeys.keys.isEmpty {
                        SurfaceCard {
                            Text("还没有分享 Key")
                                .font(.headline)
                                .foregroundStyle(AppTheme.textPrimary)
                            Text("创建后可以随时回到这里查看、复制、修改次数、有效期、速率限制、账号和模型权限。")
                                .font(.footnote)
                                .foregroundStyle(AppTheme.textSecondary)
                            Button {
                                editorTarget = SharedKeyEditorTarget(keyID: nil)
                            } label: {
                                Label("创建分享 Key", systemImage: "plus.circle.fill")
                                    .frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.large)
                        }
                    } else {
                        let columns = horizontalSizeClass == .regular
                            ? [GridItem(.flexible(), spacing: 14), GridItem(.flexible(), spacing: 14)]
                            : [GridItem(.flexible())]
                        LazyVGrid(columns: columns, spacing: 14) {
                            ForEach(sharedKeys.keys.reversed()) { key in
                                sharedKeyCard(key)
                            }
                        }
                    }
                }
                .padding(16)
            }
        }
        .appThemedBackground()
        .navigationTitle("分享 Key")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    editorTarget = SharedKeyEditorTarget(keyID: nil)
                } label: {
                    Label("新建", systemImage: "plus")
                }
            }
        }
        .sheet(item: $editorTarget) { target in
            SharedKeyEditorSheet(keyID: target.keyID) { message in
                toast = TransientMessage(text: message)
            }
            .appPresentationTheme()
        }
        .gatewayToast($toast)
    }

    private func sharedKeyCard(_ key: SharedAPIKey) -> some View {
        let status = key.status()
        let statusColor: Color = {
            switch status {
            case .active: return AppTheme.success
            case .disabled: return AppTheme.textSecondary
            case .expired, .exhausted: return AppTheme.danger
            }
        }()

        return SurfaceCard {
            HStack(alignment: .center, spacing: 8) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(key.label)
                            .font(.headline)
                            .foregroundStyle(AppTheme.textPrimary)
                            .lineLimit(1)
                        StatusPill(title: status.label, color: statusColor, glowingDot: status == .active)
                    }
                    Text(maskedCode(key.code))
                        .font(.caption.monospaced())
                        .foregroundStyle(AppTheme.textSecondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                Toggle("", isOn: Binding(
                    get: { key.enabled },
                    set: { enabled in
                        sharedKeys.updateKey(id: key.id) { current in
                            var copy = current
                            copy.enabled = enabled
                            return copy
                        }
                    }
                ))
                .labelsHidden()
            }

            Divider()

            VStack(alignment: .leading, spacing: 6) {
                metadataRow("调用次数", value: usageSummary(key))
                metadataRow("有效期", value: expirySummary(key))
                metadataRow("速率限制", value: key.requestsPerMinute.map { "\($0) 次/分" } ?? "不限")
                metadataRow("输入上下文", value: key.maxInputTokens.map { "\($0) tokens" } ?? "不限")
                metadataRow("账号权限", value: accountScopeSummary(key))
                metadataRow("模型权限", value: modelScopeSummary(key))
                metadataRow("请求与响应", value: key.saveCaptures ? "保存" : "不保存")
            }

            HStack(spacing: 10) {
                Button {
                    UIPasteboard.general.string = key.code
                    toast = TransientMessage(text: "已复制分享 Key")
                } label: {
                    Label("复制 Key", systemImage: "doc.on.doc")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)

                Button {
                    editorTarget = SharedKeyEditorTarget(keyID: key.id)
                } label: {
                    Label("编辑", systemImage: "slider.horizontal.3")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
            }
        }
    }

    private func metadataRow(_ title: String, value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(title)
                .font(.caption)
                .foregroundStyle(AppTheme.textSecondary)
            Spacer(minLength: 8)
            Text(value)
                .font(.caption.monospacedDigit())
                .foregroundStyle(AppTheme.textPrimary)
                .multilineTextAlignment(.trailing)
        }
    }

    private func maskedCode(_ code: String) -> String {
        guard code.count > 12 else { return code }
        return "\(code.prefix(9))••••\(code.suffix(4))"
    }

    private func usageSummary(_ key: SharedAPIKey) -> String {
        if let max = key.maxRequests {
            return "\(key.usedRequests) / \(max)"
        }
        return "已用 \(key.usedRequests) 次 · 不限"
    }

    private func expirySummary(_ key: SharedAPIKey) -> String {
        guard let expiresAt = key.expiresAt else { return "永久有效" }
        return expiresAt.formatted(date: .abbreviated, time: .shortened)
    }

    private func accountScopeSummary(_ key: SharedAPIKey) -> String {
        if let accounts = key.allowedAccounts {
            if accounts.isEmpty { return "未允许任何账号" }
            let labels = pool.accounts.filter { accounts.contains($0.id) }.map(\.label)
            return labels.isEmpty ? "指定 \(accounts.count) 个账号" : labels.joined(separator: "、")
        }
        if let tiers = key.allowedTiers {
            if tiers.isEmpty { return "未允许任何等级" }
            return tiers.map(\.displayName).joined(separator: " / ")
        }
        return "全部账号"
    }

    private func modelScopeSummary(_ key: SharedAPIKey) -> String {
        guard let models = key.allowedModels else { return "全部模型" }
        if models.isEmpty { return "未允许任何模型" }
        return "已选 \(models.count) 个模型"
    }
}

private struct SharedKeyEditorSheet: View {
    @EnvironmentObject private var container: AppContainer
    @EnvironmentObject private var sharedKeys: SharedKeyStore
    @EnvironmentObject private var pool: WebViewSignerPool
    @EnvironmentObject private var server: LocalHTTPServer
    @Environment(\.dismiss) private var dismiss

    let keyID: String?
    let onMessage: (String) -> Void

    private enum AccountScopeMode: String, CaseIterable, Identifiable {
        case all = "全部账号"
        case tiers = "按等级"
        case specific = "指定账号"
        var id: Self { self }
    }

    @State private var label: String = SharedAPIKeys.defaultLabel
    @State private var enabled: Bool = true
    @State private var limitRequests: Bool = false
    @State private var maxRequestsText: String = "100"
    @State private var hasExpiry: Bool = false
    @State private var expiresAt: Date = Date().addingTimeInterval(24 * 3600)
    @State private var limitRPM: Bool = false
    @State private var rpmText: String = "20"
    @State private var limitInputContext: Bool = false
    @State private var maxInputTokensText: String = "128000"
    @State private var accountScope: AccountScopeMode = .all
    @State private var selectedTiers: Set<AccountTier> = [.free, .pro, .ultra]
    @State private var selectedAccounts: Set<UUID> = []
    @State private var restrictModels: Bool = false
    @State private var selectedModels: Set<String> = []
    @State private var modelSearch: String = ""
    @State private var saveCaptures: Bool = true

    @State private var showDeleteConfirm = false
    @State private var showRegenerateConfirm = false
    @State private var showResetUsageConfirm = false
    @State private var validationError: String?

    private var existingKey: SharedAPIKey? {
        keyID.flatMap { sharedKeys.key(withID: $0) }
    }

    private var availableModels: [(upstream: String, displayID: String, title: String)] {
        let entries = server.modelCatalog.entries.isEmpty
            ? server.quotaCatalogSnapshot.entries
            : server.modelCatalog.entries
        let aliases = container.config.modelAliases
        return entries.map { entry in
            (
                upstream: entry.model.upstreamModel,
                displayID: entry.model.publicID(aliases: aliases),
                title: entry.model.displayName
            )
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                basicSection
                captureSection
                if let existing = existingKey {
                    keyActionsSection(existing)
                }
                quotaSection
                expirySection
                rateLimitSection
                inputContextSection
                accountPermissionSection
                modelPermissionSection
                if let validationError {
                    Section {
                        Text(validationError)
                            .font(.footnote)
                            .foregroundStyle(AppTheme.danger)
                    }
                    .listRowBackground(AppTheme.surface)
                }
                if existingKey != nil {
                    Section {
                        Button("删除此分享 Key", role: .destructive) {
                            showDeleteConfirm = true
                        }
                    }
                    .listRowBackground(AppTheme.surface)
                }
            }
            .scrollContentBackground(.hidden)
            .appThemedBackground()
            .navigationTitle(existingKey == nil ? "新建分享 Key" : "编辑分享 Key")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { save() }
                        .fontWeight(.semibold)
                }
            }
            .onAppear(perform: loadInitialState)
            .confirmationDialog("删除分享 Key", isPresented: $showDeleteConfirm, titleVisibility: .visible) {
                Button("删除", role: .destructive) {
                    if let keyID {
                        sharedKeys.deleteKey(id: keyID)
                        onMessage("已删除分享 Key")
                        dismiss()
                    }
                }
                Button("取消", role: .cancel) {}
            } message: {
                Text("删除后使用该 Key 的客户端将立即无法访问接口。")
            }
            .confirmationDialog("重新生成 Key？", isPresented: $showRegenerateConfirm, titleVisibility: .visible) {
                Button("重新生成", role: .destructive) {
                    if let keyID,
                       let code = sharedKeys.regenerateCode(id: keyID, masterAPIKey: container.config.localAPIKey) {
                        UIPasteboard.general.string = code
                        onMessage("已重新生成并复制新 Key")
                    }
                }
                Button("取消", role: .cancel) {}
            } message: {
                Text("旧 Key 会立即失效，新 Key 将自动复制到剪贴板。")
            }
            .confirmationDialog("重置已使用次数？", isPresented: $showResetUsageConfirm, titleVisibility: .visible) {
                Button("重置为 0") {
                    if let keyID {
                        sharedKeys.resetUsage(id: keyID)
                        onMessage("已重置使用次数")
                    }
                }
                Button("取消", role: .cancel) {}
            }
        }
    }

    private var basicSection: some View {
        Section("基本信息") {
            TextField("名称（如：朋友 / 备用机）", text: $label)
                .listRowBackground(AppTheme.surface)
            Toggle("启用此 Key", isOn: $enabled)
                .listRowBackground(AppTheme.surface)
        }
    }

    private var captureSection: some View {
        Section {
            Toggle("保存请求与响应", isOn: $saveCaptures)
                .listRowBackground(AppTheme.surface)
        } header: {
            Text("请求与响应")
        } footer: {
            Text("关闭后该 Key 的请求只保留调用记录与用量，不保存请求与响应报文，节省空间并保护隐私。")
        }
    }

    private func keyActionsSection(_ key: SharedAPIKey) -> some View {
        Section("密钥与使用情况") {
            VStack(alignment: .leading, spacing: 6) {
                Text(key.code)
                    .font(.caption.monospaced())
                    .foregroundStyle(AppTheme.textPrimary)
                    .textSelection(.enabled)
                Text("已成功调用 \(key.usedRequests) 次")
                    .font(.caption)
                    .foregroundStyle(AppTheme.textSecondary)
            }
            .listRowBackground(AppTheme.surface)

            Button {
                UIPasteboard.general.string = key.code
                onMessage("已复制分享 Key")
            } label: {
                Label("复制完整 Key", systemImage: "doc.on.doc")
            }
            .listRowBackground(AppTheme.surface)

            Button {
                showRegenerateConfirm = true
            } label: {
                Label("重新生成 Key", systemImage: "arrow.triangle.2.circlepath")
            }
            .listRowBackground(AppTheme.surface)

            if key.usedRequests > 0 {
                Button {
                    showResetUsageConfirm = true
                } label: {
                    Label("重置已使用次数", systemImage: "counterclockwise")
                }
                .listRowBackground(AppTheme.surface)
            }
        }
    }

    private var quotaSection: some View {
        Section {
            Toggle("限制总调用次数", isOn: $limitRequests)
                .listRowBackground(AppTheme.surface)
            if limitRequests {
                HStack {
                    Text("最大成功次数")
                    Spacer()
                    TextField("100", text: $maxRequestsText)
                        .keyboardType(.numberPad)
                        .multilineTextAlignment(.trailing)
                        .frame(maxWidth: 120)
                }
                .listRowBackground(AppTheme.surface)
            }
        } header: {
            Text("总量控制")
        } footer: {
            Text("只有成功完成的请求才扣减 1 次，失败或取消不扣次数。")
        }
    }

    private var expirySection: some View {
        Section("有效期") {
            Toggle("设置到期时间", isOn: $hasExpiry)
                .listRowBackground(AppTheme.surface)
            if hasExpiry {
                HStack(spacing: 8) {
                    quickExpiryButton("1 小时", seconds: 3_600)
                    quickExpiryButton("1 天", seconds: 86_400)
                    quickExpiryButton("7 天", seconds: 7 * 86_400)
                    quickExpiryButton("30 天", seconds: 30 * 86_400)
                }
                .listRowBackground(AppTheme.surface)

                DatePicker("到期时间", selection: $expiresAt, in: Date()..., displayedComponents: [.date, .hourAndMinute])
                    .listRowBackground(AppTheme.surface)
            }
        }
    }

    private func quickExpiryButton(_ title: String, seconds: TimeInterval) -> some View {
        Button(title) {
            expiresAt = Date().addingTimeInterval(seconds)
        }
        .buttonStyle(.bordered)
        .controlSize(.mini)
    }

    private var rateLimitSection: some View {
        Section {
            Toggle("限制每分钟请求数（RPM）", isOn: $limitRPM)
                .listRowBackground(AppTheme.surface)
            if limitRPM {
                HStack {
                    Text("每分钟上限")
                    Spacer()
                    TextField("20", text: $rpmText)
                        .keyboardType(.numberPad)
                        .multilineTextAlignment(.trailing)
                        .frame(maxWidth: 120)
                }
                .listRowBackground(AppTheme.surface)
            }
        } header: {
            Text("速率限制")
        } footer: {
            Text("超出速率限制时返回 HTTP 429 并附带 Retry-After。")
        }
    }

    private var inputContextSection: some View {
        Section {
            Toggle("限制输入上下文", isOn: $limitInputContext)
                .listRowBackground(AppTheme.surface)
            if limitInputContext {
                HStack {
                    Text("输入上限（tokens）")
                    Spacer()
                    TextField("128000", text: $maxInputTokensText)
                        .keyboardType(.numberPad)
                        .multilineTextAlignment(.trailing)
                        .frame(maxWidth: 140)
                }
                .listRowBackground(AppTheme.surface)
            }
        } header: {
            Text("输入上下文")
        } footer: {
            Text("按估算 tokens 计：中文约 1 字 = 1 token，英文/数字约 4 字符 = 1 token，图片/文件每份约 258 tokens，工具定义也计入。超过上限时本地直接拒绝，不请求上游、不扣分享 Key 次数；关闭开关即不限制。")
        }
    }

    private var accountPermissionSection: some View {
        Section("账号权限") {
            Picker("允许使用的账号", selection: $accountScope) {
                ForEach(AccountScopeMode.allCases) { mode in
                    Text(mode.rawValue).tag(mode)
                }
            }
            .pickerStyle(.segmented)
            .listRowBackground(AppTheme.surface)

            if accountScope == .tiers {
                ForEach(AccountTier.quotaTiers, id: \.self) { tier in
                    Toggle(tier.displayName, isOn: Binding(
                        get: { selectedTiers.contains(tier) },
                        set: { on in
                            if on { selectedTiers.insert(tier) } else { selectedTiers.remove(tier) }
                        }
                    ))
                    .listRowBackground(AppTheme.surface)
                }
            } else if accountScope == .specific {
                if pool.accounts.isEmpty {
                    Text("当前还没有添加任何账号")
                        .font(.footnote)
                        .foregroundStyle(AppTheme.textSecondary)
                        .listRowBackground(AppTheme.surface)
                } else {
                    ForEach(pool.accounts) { account in
                        Toggle(isOn: Binding(
                            get: { selectedAccounts.contains(account.id) },
                            set: { on in
                                if on { selectedAccounts.insert(account.id) } else { selectedAccounts.remove(account.id) }
                            }
                        )) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(account.label)
                                    .foregroundStyle(AppTheme.textPrimary)
                                Text(account.session.accountTier.displayName)
                                    .font(.caption)
                                    .foregroundStyle(AppTheme.textSecondary)
                            }
                        }
                        .listRowBackground(AppTheme.surface)
                    }
                }
            }
        }
    }

    private var modelPermissionSection: some View {
        Section {
            Toggle("限制可用模型", isOn: $restrictModels)
                .listRowBackground(AppTheme.surface)
            if restrictModels {
                TextField("搜索模型", text: $modelSearch)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .listRowBackground(AppTheme.surface)

                let query = modelSearch.trimmingCharacters(in: .whitespacesAndNewlines)
                let filtered = availableModels.filter {
                    query.isEmpty
                        || $0.displayID.localizedCaseInsensitiveContains(query)
                        || $0.upstream.localizedCaseInsensitiveContains(query)
                        || $0.title.localizedCaseInsensitiveContains(query)
                }
                ForEach(filtered, id: \.upstream) { item in
                    Toggle(isOn: Binding(
                        get: { selectedModels.contains(item.upstream) },
                        set: { on in
                            if on { selectedModels.insert(item.upstream) } else { selectedModels.remove(item.upstream) }
                        }
                    )) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.title)
                                .font(.subheadline)
                                .foregroundStyle(AppTheme.textPrimary)
                            Text(item.displayID)
                                .font(.caption.monospaced())
                                .foregroundStyle(AppTheme.textSecondary)
                        }
                    }
                    .listRowBackground(AppTheme.surface)
                }
            }
        } header: {
            Text("模型权限")
        } footer: {
            Text("勾选基础模型会自动涵盖其思考等级变体（如 -low / -high）。")
        }
    }

    private func loadInitialState() {
        guard let existing = existingKey else { return }
        label = existing.label
        enabled = existing.enabled
        saveCaptures = existing.saveCaptures
        if let max = existing.maxRequests {
            limitRequests = true
            maxRequestsText = String(max)
        }
        if let exp = existing.expiresAt {
            hasExpiry = true
            expiresAt = exp
        }
        if let rpm = existing.requestsPerMinute {
            limitRPM = true
            rpmText = String(rpm)
        }
        if let limit = existing.maxInputTokens {
            limitInputContext = true
            maxInputTokensText = String(limit)
        }
        if let accounts = existing.allowedAccounts {
            accountScope = .specific
            selectedAccounts = Set(accounts)
        } else if let tiers = existing.allowedTiers {
            accountScope = .tiers
            selectedTiers = Set(tiers)
        } else {
            accountScope = .all
        }
        if let models = existing.allowedModels {
            restrictModels = true
            selectedModels = Set(models)
        }
    }

    private func save() {
        validationError = nil
        var maxRequests: Int64? = nil
        if limitRequests {
            guard let parsed = Int64(maxRequestsText.trimmingCharacters(in: .whitespacesAndNewlines)), parsed > 0 else {
                validationError = "请输入大于 0 的最大成功次数。"
                return
            }
            maxRequests = parsed
        }
        var rpm: Int? = nil
        if limitRPM {
            guard let parsed = Int(rpmText.trimmingCharacters(in: .whitespacesAndNewlines)), parsed > 0 else {
                validationError = "请输入大于 0 的每分钟请求上限。"
                return
            }
            rpm = min(parsed, SharedAPIKeys.maxRequestsPerMinute)
        }

        var maxInputTokens: Int? = nil
        if limitInputContext {
            guard let parsed = Int(maxInputTokensText.trimmingCharacters(in: .whitespacesAndNewlines)),
                  parsed > 0, parsed <= InputContextEstimator.maxInputTokens else {
                validationError = "请输入 1–\(InputContextEstimator.maxInputTokens) 之间的输入上下文上限。"
                return
            }
            maxInputTokens = parsed
        }

        let allowedAccounts: [UUID]? = accountScope == .specific ? Array(selectedAccounts) : nil
        let allowedTiers: [AccountTier]? = accountScope == .tiers ? Array(selectedTiers) : nil
        let allowedModels: [String]? = restrictModels ? Array(selectedModels) : nil
        let finalExpiry: Date? = hasExpiry ? expiresAt : nil

        if let keyID {
            sharedKeys.updateKey(id: keyID) { current in
                var copy = current
                copy.label = label
                copy.enabled = enabled
                copy.maxRequests = maxRequests
                copy.expiresAt = finalExpiry
                copy.requestsPerMinute = rpm
                copy.maxInputTokens = maxInputTokens
                copy.allowedAccounts = allowedAccounts
                copy.allowedTiers = allowedTiers
                copy.allowedModels = allowedModels
                copy.saveCaptures = saveCaptures
                return copy
            }
            onMessage("已保存分享 Key")
        } else {
            let created = sharedKeys.createKey(masterAPIKey: container.config.localAPIKey) { code in
                SharedAPIKey(
                    label: label,
                    code: code,
                    enabled: enabled,
                    maxRequests: maxRequests,
                    expiresAt: finalExpiry,
                    requestsPerMinute: rpm,
                    maxInputTokens: maxInputTokens,
                    allowedModels: allowedModels,
                    allowedAccounts: allowedAccounts,
                    allowedTiers: allowedTiers,
                    saveCaptures: saveCaptures
                )
            }
            UIPasteboard.general.string = created.code
            onMessage("已创建并复制分享 Key")
        }
        dismiss()
    }
}
