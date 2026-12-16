import PhotosUI
import SwiftUI
import UIKit

struct CustomThemeView: View {
    @EnvironmentObject private var container: AppContainer
    @Environment(\.colorScheme) private var colorScheme

    @State private var editingDark: Bool = false
    @State private var initializedMode = false
    @State private var selectedPhotoItem: PhotosPickerItem?
    @State private var previewImage: UIImage?
    @State private var isImportingImage = false
    @State private var toast: TransientMessage?

    private var theme: CustomTheme {
        container.config.customTheme
    }

    private var profile: CustomThemeProfile {
        theme.profile(isDark: editingDark)
    }

    var body: some View {
        Form {
            Section {
                Toggle("启用自定义主题", isOn: Binding(
                    get: { container.config.customTheme.enabled },
                    set: { enabled in
                        var updated = container.config.customTheme
                        updated.enabled = enabled
                        container.config.customTheme = updated.normalized()
                    }
                ))
                .listRowBackground(AppTheme.surface)

                Picker("正在编辑", selection: $editingDark) {
                    Text("日间模式").tag(false)
                    Text("夜间模式").tag(true)
                }
                .pickerStyle(.segmented)
                .listRowBackground(AppTheme.surface)
            } footer: {
                Text("日间与夜间主题分别独立保存，仍由「外观」设置决定当前显示日间或夜间主题。修改任意配色或背景图会自动启用自定义主题。")
            }

            previewSection
            colorsSection
            backgroundImageSection
            resetSection
        }
        .scrollContentBackground(.hidden)
        .appThemedBackground()
        .navigationTitle("自定义主题")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            if !initializedMode {
                editingDark = (colorScheme == .dark)
                initializedMode = true
            }
        }
        .task(id: "\(editingDark)|\(profile.backgroundImage)") {
            guard !profile.backgroundImage.isEmpty else {
                previewImage = nil
                return
            }
            let name = profile.backgroundImage
            previewImage = await Task.detached(priority: .userInitiated) {
                ThemeBackgroundStore.shared.loadImage(name: name)
            }.value
        }
        .onChange(of: selectedPhotoItem) { _, newItem in
            guard let newItem else { return }
            importSelectedPhoto(newItem)
        }
        .gatewayToast($toast)
    }

    private var previewSection: some View {
        let bgHex = profile.backgroundHex ?? (editingDark ? AppTheme.defaultDarkBackgroundHex : AppTheme.defaultLightBackgroundHex)
        let surfaceHex = profile.surfaceHex ?? (editingDark ? AppTheme.defaultDarkSurfaceHex : AppTheme.defaultLightSurfaceHex)
        let textHex = profile.textHex ?? (editingDark ? AppTheme.defaultDarkTextHex : AppTheme.defaultLightTextHex)
        let secondaryHex = profile.secondaryTextHex ?? (editingDark ? AppTheme.defaultDarkSecondaryTextHex : AppTheme.defaultLightSecondaryTextHex)
        let accentHex = profile.accentHex ?? (editingDark ? AppTheme.defaultDarkAccentHex : AppTheme.defaultLightAccentHex)

        return Section("实时预览") {
            ZStack {
                AppTheme.color(hex: bgHex)
                if let previewImage, profile.backgroundImageOpacity > 0 {
                    Image(uiImage: previewImage)
                        .resizable()
                        .scaledToFill()
                        .opacity(profile.backgroundImageOpacity)
                }
                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        Text("GGGateway_JiQi")
                            .font(.headline)
                            .foregroundStyle(AppTheme.color(hex: textHex))
                        Spacer()
                        Text("运行中")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 4)
                            .background(AppTheme.color(hex: accentHex), in: Capsule())
                    }
                    Text("本地 API 网关正在监听 127.0.0.1:\(String(container.config.port))")
                        .font(.caption)
                        .foregroundStyle(AppTheme.color(hex: secondaryHex))
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .fill(AppTheme.color(hex: surfaceHex, alpha: previewImage != nil && profile.backgroundImageOpacity > 0 ? 0.88 : 1.0))
                )
                .padding(14)
            }
            .frame(height: 120)
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            .listRowInsets(EdgeInsets(top: 8, leading: 12, bottom: 8, trailing: 12))
            .listRowBackground(Color.clear)
        }
    }

    private var colorsSection: some View {
        Section("配色（\(editingDark ? "夜间" : "日间")）") {
            colorPickerRow(
                title: "强调色",
                currentHex: profile.accentHex,
                defaultHex: editingDark ? AppTheme.defaultDarkAccentHex : AppTheme.defaultLightAccentHex
            ) { hex in
                updateProfile { $0.accentHex = hex }
            }
            colorPickerRow(
                title: "背景色",
                currentHex: profile.backgroundHex,
                defaultHex: editingDark ? AppTheme.defaultDarkBackgroundHex : AppTheme.defaultLightBackgroundHex
            ) { hex in
                updateProfile { $0.backgroundHex = hex }
            }
            colorPickerRow(
                title: "卡片背景色",
                currentHex: profile.surfaceHex,
                defaultHex: editingDark ? AppTheme.defaultDarkSurfaceHex : AppTheme.defaultLightSurfaceHex
            ) { hex in
                updateProfile { $0.surfaceHex = hex }
            }
            colorPickerRow(
                title: "主要文字",
                currentHex: profile.textHex,
                defaultHex: editingDark ? AppTheme.defaultDarkTextHex : AppTheme.defaultLightTextHex
            ) { hex in
                updateProfile { $0.textHex = hex }
            }
            colorPickerRow(
                title: "次要文字",
                currentHex: profile.secondaryTextHex,
                defaultHex: editingDark ? AppTheme.defaultDarkSecondaryTextHex : AppTheme.defaultLightSecondaryTextHex
            ) { hex in
                updateProfile { $0.secondaryTextHex = hex }
            }
        }
    }

    private func colorPickerRow(
        title: String,
        currentHex: UInt32?,
        defaultHex: UInt32,
        onChange: @escaping (UInt32?) -> Void
    ) -> some View {
        let resolvedHex = currentHex ?? defaultHex
        return HStack(spacing: 10) {
            ColorPicker(selection: Binding(
                get: { AppTheme.color(hex: resolvedHex) },
                set: { newColor in
                    if let hex = AppTheme.hexValue(from: newColor) {
                        onChange(hex)
                    }
                }
            ), supportsOpacity: false) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .foregroundStyle(AppTheme.textPrimary)
                    Text(currentHex == nil ? "默认 \(AppTheme.hexString(defaultHex))" : AppTheme.hexString(resolvedHex))
                        .font(.caption.monospaced())
                        .foregroundStyle(AppTheme.textSecondary)
                }
            }
            if currentHex != nil {
                Button("默认") {
                    onChange(nil)
                }
                .font(.caption)
                .buttonStyle(.bordered)
                .controlSize(.mini)
            }
        }
        .listRowBackground(AppTheme.surface)
    }

    private var backgroundImageSection: some View {
        Section {
            PhotosPicker(selection: $selectedPhotoItem, matching: .images, photoLibrary: .shared()) {
                HStack {
                    Label(profile.backgroundImage.isEmpty ? "选择背景图片" : "更换背景图片", systemImage: "photo.on.rectangle")
                    Spacer()
                    if isImportingImage {
                        ProgressView()
                    } else if !profile.backgroundImage.isEmpty {
                        Text("已设置")
                            .font(.caption)
                            .foregroundStyle(AppTheme.textSecondary)
                    }
                }
            }
            .disabled(isImportingImage)
            .listRowBackground(AppTheme.surface)

            if !profile.backgroundImage.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text("背景图片透明度")
                            .foregroundStyle(AppTheme.textPrimary)
                        Spacer()
                        Text("\(Int((profile.backgroundImageOpacity * 100).rounded()))%")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(AppTheme.textSecondary)
                    }
                    Slider(
                        value: Binding(
                            get: { profile.backgroundImageOpacity },
                            set: { newValue in
                                updateProfile(activate: true) { $0.backgroundImageOpacity = newValue }
                            }
                        ),
                        in: 0...1,
                        step: 0.05
                    )
                }
                .listRowBackground(AppTheme.surface)

                Button("清除背景图片", role: .destructive) {
                    let oldName = profile.backgroundImage
                    updateProfile(activate: false) {
                        $0.backgroundImage = ""
                        $0.backgroundImageOpacity = 1.0
                    }
                    ThemeBackgroundStore.shared.delete(name: oldName)
                    previewImage = nil
                    toast = TransientMessage(text: "已清除背景图片")
                }
                .listRowBackground(AppTheme.surface)
            }
        } header: {
            Text("背景图片（单张最大 30 MB）")
        }
    }

    private var resetSection: some View {
        Section {
            Button("恢复本模式默认配色", role: .destructive) {
                updateProfile(activate: false) {
                    $0.accentHex = nil
                    $0.backgroundHex = nil
                    $0.surfaceHex = nil
                    $0.textHex = nil
                    $0.secondaryTextHex = nil
                }
                toast = TransientMessage(text: "已恢复\(editingDark ? "夜间" : "日间")默认配色")
            }
            .listRowBackground(AppTheme.surface)
        }
    }

    private func updateProfile(activate: Bool = true, _ mutate: (inout CustomThemeProfile) -> Void) {
        var updatedTheme = container.config.customTheme
        var updatedProfile = updatedTheme.profile(isDark: editingDark)
        mutate(&updatedProfile)
        updatedTheme.setProfile(updatedProfile, isDark: editingDark)
        if activate {
            updatedTheme.enabled = true
        }
        container.config.customTheme = updatedTheme.normalized()
    }

    private func importSelectedPhoto(_ item: PhotosPickerItem) {
        isImportingImage = true
        let oldImage = profile.backgroundImage
        Task {
            defer {
                isImportingImage = false
                selectedPhotoItem = nil
            }
            do {
                guard let data = try await item.loadTransferable(type: Data.self) else {
                    toast = TransientMessage(text: "无法读取所选图片")
                    return
                }
                let savedName = try await Task.detached(priority: .userInitiated) {
                    try ThemeBackgroundStore.shared.importImageData(data)
                }.value
                updateProfile(activate: true) { $0.backgroundImage = savedName }
                if !oldImage.isEmpty && oldImage != savedName {
                    ThemeBackgroundStore.shared.delete(name: oldImage)
                }
                toast = TransientMessage(text: "已设置背景图片")
            } catch {
                toast = TransientMessage(text: error.localizedDescription)
            }
        }
    }
}
