import SwiftUI

/// 7d-8 三重 G + 澄闪金星矢量徽标（紧裁至 G 外环最下沿，底边零留白）
struct GatewayBrandMark: View {
    var body: some View {
        let bands = AppTheme.brandMarkBands
        let starColor = AppTheme.brandStar
        Canvas { context, size in
            let scale = min(size.width, size.height) / 91.25
            context.scaleBy(x: scale, y: scale)
            context.translateBy(x: -18.25, y: -10.5)

            context.drawLayer { layer in
                layer.translateBy(x: -2, y: 2)
                layer.clip(to: Self.bandContourPath)
                layer.fill(Path(ellipseIn: CGRect(x: 60 - 41, y: 60 - 41, width: 82, height: 82)), with: .color(bands.outer))
                layer.fill(Path(ellipseIn: CGRect(x: 60 - 29.5, y: 60 - 29.5, width: 59, height: 59)), with: .color(bands.middle))
                layer.fill(Path(ellipseIn: CGRect(x: 60 - 20.5, y: 60 - 20.5, width: 41, height: 41)), with: .color(bands.inner))
                layer.fill(Path(CGRect(x: 60, y: 56.5, width: 42, height: 8.5)), with: .color(bands.outer))
            }

            context.fill(Self.fourPointStar(cx: 96, cy: 24, radius: 13.5, innerRatio: 0.36), with: .color(starColor))
        }
        .aspectRatio(1, contentMode: .fit)
        .accessibilityHidden(true)
    }

    private static let bandContourPath: Path = {
        let c: CGFloat = 60
        let r0: CGFloat = 39.75
        let r3: CGFloat = 13.0
        let a0: CGFloat = -45
        let yTop: CGFloat = 57.5
        let ro: CGFloat = 5.2
        let ri: CGFloat = 2.8

        func rad(_ deg: CGFloat) -> CGFloat { deg * .pi / 180 }
        func deg(_ rad: CGFloat) -> CGFloat { rad * 180 / .pi }
        func point(cx: CGFloat, cy: CGFloat, r: CGFloat, angleDeg: CGFloat) -> CGPoint {
            CGPoint(x: cx + r * cos(rad(angleDeg)), y: cy + r * sin(rad(angleDeg)))
        }

        let ang1 = a0 - deg(asin(ro / (r0 - ro)))
        let ang2 = a0 - deg(asin(ri / (r3 + ri)))
        let dy3 = (yTop + ro) - c
        let dx3 = sqrt((r0 - ro) * (r0 - ro) - dy3 * dy3)
        let ang3 = deg(atan2(dy3, dx3))
        let dy4 = (yTop + ri) - c
        let dx4 = sqrt((r3 + ri) * (r3 + ri) - dy4 * dy4)
        let ang4 = deg(atan2(dy4, dx4))

        let c1 = point(cx: c, cy: c, r: r0 - ro, angleDeg: ang1)
        let c2 = point(cx: c, cy: c, r: r3 + ri, angleDeg: ang2)
        let c3 = CGPoint(x: c + dx3, y: yTop + ro)
        let c4 = CGPoint(x: c + dx4, y: yTop + ri)

        var path = Path()
        path.move(to: point(cx: c1.x, cy: c1.y, r: ro, angleDeg: 45))
        path.addArc(center: c1, radius: ro, startAngle: .degrees(45), endAngle: .degrees(ang1), clockwise: true)
        path.addArc(center: CGPoint(x: c, y: c), radius: r0, startAngle: .degrees(ang1), endAngle: .degrees(ang3), clockwise: true)
        path.addArc(center: c3, radius: ro, startAngle: .degrees(ang3), endAngle: .degrees(-90), clockwise: true)
        path.addLine(to: point(cx: c4.x, cy: c4.y, r: ri, angleDeg: -90))
        path.addArc(center: c4, radius: ri, startAngle: .degrees(-90), endAngle: .degrees(ang4 - 180), clockwise: true)
        path.addArc(center: CGPoint(x: c, y: c), radius: r3, startAngle: .degrees(ang4), endAngle: .degrees(ang2), clockwise: false)
        path.addArc(center: c2, radius: ri, startAngle: .degrees(ang2 + 180), endAngle: .degrees(45), clockwise: true)
        path.closeSubpath()
        return path
    }()

    static func fourPointStar(cx: CGFloat, cy: CGFloat, radius: CGFloat, innerRatio: CGFloat) -> Path {
        let a = radius * innerRatio
        var path = Path()
        path.move(to: CGPoint(x: cx, y: cy - radius))
        path.addCurve(to: CGPoint(x: cx + radius, y: cy), control1: CGPoint(x: cx, y: cy - a), control2: CGPoint(x: cx + a, y: cy))
        path.addCurve(to: CGPoint(x: cx, y: cy + radius), control1: CGPoint(x: cx + a, y: cy), control2: CGPoint(x: cx, y: cy + a))
        path.addCurve(to: CGPoint(x: cx - radius, y: cy), control1: CGPoint(x: cx, y: cy + a), control2: CGPoint(x: cx - a, y: cy))
        path.addCurve(to: CGPoint(x: cx, y: cy - radius), control1: CGPoint(x: cx - a, y: cy), control2: CGPoint(x: cx, y: cy - a))
        path.closeSubpath()
        return path
    }
}

/// 24×24 GitHub Invertocat 矢量图标
struct GitHubMarkIcon: Shape {
    func path(in rect: CGRect) -> Path {
        let scale = min(rect.width, rect.height) / 24.0
        let dx = rect.minX + (rect.width - 24.0 * scale) * 0.5
        let dy = rect.minY + (rect.height - 24.0 * scale) * 0.5
        func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: dx + x * scale, y: dy + y * scale)
        }
        var p = Path()
        p.move(to: pt(12.000, 0.297))
        p.addCurve(to: pt(0.000, 12.297), control1: pt(5.370, 0.297), control2: pt(0.000, 5.670))
        p.addCurve(to: pt(8.205, 23.682), control1: pt(0.000, 17.600), control2: pt(3.438, 22.097))
        p.addCurve(to: pt(9.025, 23.105), control1: pt(8.805, 23.795), control2: pt(9.025, 23.424))
        p.addCurve(to: pt(9.010, 21.065), control1: pt(9.025, 22.820), control2: pt(9.015, 22.065))
        p.addCurve(to: pt(4.968, 19.455), control1: pt(5.672, 21.789), control2: pt(4.968, 19.455))
        p.addCurve(to: pt(3.633, 17.700), control1: pt(4.422, 18.070), control2: pt(3.633, 17.700))
        p.addCurve(to: pt(3.717, 16.971), control1: pt(2.546, 16.956), control2: pt(3.717, 16.971))
        p.addCurve(to: pt(5.555, 18.207), control1: pt(4.922, 17.055), control2: pt(5.555, 18.207))
        p.addCurve(to: pt(9.050, 19.205), control1: pt(6.625, 20.042), control2: pt(8.364, 19.512))
        p.addCurve(to: pt(9.810, 17.600), control1: pt(9.158, 18.429), control2: pt(9.467, 17.900))
        p.addCurve(to: pt(4.344, 11.670), control1: pt(7.145, 17.300), control2: pt(4.344, 16.268))
        p.addCurve(to: pt(5.579, 8.450), control1: pt(4.344, 10.360), control2: pt(4.809, 9.290))
        p.addCurve(to: pt(5.684, 5.274), control1: pt(5.444, 8.147), control2: pt(5.039, 6.927))
        p.addCurve(to: pt(8.984, 6.504), control1: pt(5.684, 5.274), control2: pt(6.689, 4.952))
        p.addCurve(to: pt(11.984, 6.099), control1: pt(9.944, 6.237), control2: pt(10.964, 6.105))
        p.addCurve(to: pt(14.984, 6.504), control1: pt(13.004, 6.105), control2: pt(14.024, 6.237))
        p.addCurve(to: pt(18.269, 5.274), control1: pt(17.264, 4.952), control2: pt(18.269, 5.274))
        p.addCurve(to: pt(18.389, 8.450), control1: pt(18.914, 6.927), control2: pt(18.509, 8.147))
        p.addCurve(to: pt(19.619, 11.670), control1: pt(19.154, 9.290), control2: pt(19.619, 10.360))
        p.addCurve(to: pt(14.144, 17.590), control1: pt(19.619, 16.280), control2: pt(16.814, 17.295))
        p.addCurve(to: pt(14.954, 19.810), control1: pt(14.564, 17.950), control2: pt(14.954, 18.686))
        p.addCurve(to: pt(14.939, 23.096), control1: pt(14.954, 21.416), control2: pt(14.939, 22.706))
        p.addCurve(to: pt(15.764, 23.666), control1: pt(14.939, 23.411), control2: pt(15.149, 23.786))
        p.addCurve(to: pt(24.000, 12.297), control1: pt(20.565, 22.092), control2: pt(24.000, 17.592))
        p.addCurve(to: pt(12.000, 0.297), control1: pt(24.000, 5.670), control2: pt(18.627, 0.297))
        p.closeSubpath()
        return p
    }
}

/// B6-2 首页启停按钮：三阶纯平结构（柔和外框 + 反白缝 + 柔底内垫 + 光学均衡大图标 + 右上金星微破框）
struct GatewayServiceToggleButton: View {
    let isRunning: Bool
    let isStarting: Bool
    let action: () -> Void

    var body: some View {
        let colors = AppTheme.serviceButtonColors(isRunning: isRunning, isStarting: isStarting)
        let starColor = AppTheme.brandStar
        Button(action: action) {
            Color.clear
                .frame(width: 51, height: 51)
                .overlay {
                    Canvas { context, _ in
                        let bleed: CGFloat = 6
                        let scale: CGFloat = 51.0 / 54.0
                        context.translateBy(x: bleed, y: bleed)
                        context.scaleBy(x: scale, y: scale)

                        let innerPad = Path(roundedRect: CGRect(x: 5, y: 5, width: 44, height: 44), cornerRadius: 11, style: .continuous)
                        let fullFrame = Path(roundedRect: CGRect(x: 1.2, y: 1.2, width: 51.6, height: 51.6), cornerRadius: 14.5, style: .continuous)

                        if isRunning {
                            context.stroke(fullFrame, with: .color(colors.outer), style: StrokeStyle(lineWidth: 2.2))
                            context.fill(innerPad, with: .color(colors.pad))
                            let stop = Path(roundedRect: CGRect(x: 16.25, y: 16.25, width: 21.5, height: 21.5), cornerRadius: 5.4, style: .continuous)
                            context.fill(stop, with: .color(colors.icon))
                        } else if isStarting {
                            context.stroke(
                                fullFrame,
                                with: .color(colors.outer),
                                style: StrokeStyle(lineWidth: 2.2, lineCap: .round, dash: [10, 6])
                            )
                            context.fill(innerPad, with: .color(colors.pad))
                            context.stroke(Self.cancelPath, with: .color(colors.icon), style: StrokeStyle(lineWidth: 3.6, lineCap: .round))
                        } else {
                            context.stroke(Self.brokenFramePath, with: .color(colors.outer), style: StrokeStyle(lineWidth: 2.2, lineCap: .round))
                            context.fill(innerPad, with: .color(colors.pad))
                            context.fill(Self.playPath, with: .color(colors.icon))
                            context.fill(GatewayBrandMark.fourPointStar(cx: 50.6, cy: 3.4, radius: 7.4, innerRatio: 0.32), with: .color(starColor))
                        }
                    }
                    .frame(width: 63, height: 63)
                }
                .contentShape(RoundedRectangle(cornerRadius: 14.5, style: .continuous))
        }
        .buttonStyle(ServiceTogglePressStyle())
        .accessibilityLabel(isRunning ? "停止服务" : (isStarting ? "取消启动" : "启动服务"))
    }

    private static let brokenFramePath: Path = {
        var path = Path()
        path.move(to: CGPoint(x: 38.3, y: 1.2))
        path.addLine(to: CGPoint(x: 15.7, y: 1.2))
        path.addArc(center: CGPoint(x: 15.7, y: 15.7), radius: 14.5, startAngle: .degrees(-90), endAngle: .degrees(-180), clockwise: true)
        path.addLine(to: CGPoint(x: 1.2, y: 38.3))
        path.addArc(center: CGPoint(x: 15.7, y: 38.3), radius: 14.5, startAngle: .degrees(180), endAngle: .degrees(90), clockwise: true)
        path.addLine(to: CGPoint(x: 38.3, y: 52.8))
        path.addArc(center: CGPoint(x: 38.3, y: 38.3), radius: 14.5, startAngle: .degrees(90), endAngle: .degrees(0), clockwise: true)
        path.addLine(to: CGPoint(x: 52.8, y: 15.7))
        return path
    }()

    private static let cancelPath: Path = {
        let s: CGFloat = (21.5 - 3.6) / 2.0
        var path = Path()
        path.move(to: CGPoint(x: 27 - s, y: 27 - s))
        path.addLine(to: CGPoint(x: 27 + s, y: 27 + s))
        path.move(to: CGPoint(x: 27 + s, y: 27 - s))
        path.addLine(to: CGPoint(x: 27 - s, y: 27 + s))
        return path
    }()

    private static let playPath: Path = {
        let cx: CGFloat = 27
        let cy: CGFloat = 27
        let visH: CGFloat = 23.8
        let visW: CGFloat = visH * 0.88
        let r: CGFloat = 3.0
        let dxOpt: CGFloat = 1.5

        var a = visH / 2
        var w = visW
        for _ in 0..<8 {
            let alpha = atan2(a, w)
            let d0 = r / tan((.pi / 2 - alpha) / 2)
            a = visH / 2 + d0 - r
            w = visW + r / sin(alpha) - r
        }
        let xL = cx + dxOpt - visW / 2
        let p0 = CGPoint(x: xL, y: cy - a)
        let p1 = CGPoint(x: xL + w, y: cy)
        let p2 = CGPoint(x: xL, y: cy + a)

        let mid = CGPoint(x: (p2.x + p0.x) / 2, y: (p2.y + p0.y) / 2)
        var path = Path()
        path.move(to: mid)
        path.addArc(tangent1End: p0, tangent2End: p1, radius: r)
        path.addArc(tangent1End: p1, tangent2End: p2, radius: r)
        path.addArc(tangent1End: p2, tangent2End: p0, radius: r)
        path.closeSubpath()
        return path
    }()
}

private struct ServiceTogglePressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.94 : 1.0)
            .animation(.easeOut(duration: 0.14), value: configuration.isPressed)
    }
}
