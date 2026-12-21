package com.gggateway.app

import com.gggateway.gateway.ReleaseUpdates

internal object ProjectInfo {
    const val ORIGINAL_REPOSITORY = "GoldenglowMeow/GGGateway"

    // 仓库公开后填写 "GitHub 用户名/GGGateway_JiQi"；留空时更新检查不可用。
    const val FORK_REPOSITORY = "Extremely2333/GGGateway_JiQi"

    val originalUrl: String get() = "https://github.com/$ORIGINAL_REPOSITORY"

    val forkUrl: String? get() = ReleaseUpdates.repositoryUrl(FORK_REPOSITORY)
}
