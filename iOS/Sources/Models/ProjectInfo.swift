import Foundation

enum ProjectInfo {
    static let originalRepository = "GoldenglowMeow/GGGateway"
    static let forkRepository = "Extremely2333/GGGateway_JiQi"

    static var originalURL: URL? {
        AppReleaseSource.repositoryURL(for: originalRepository)
    }

    static var forkURL: URL? {
        AppReleaseSource.repositoryURL(for: forkRepository)
    }
}
