package com.gggateway.app

import android.content.Context
import android.content.SharedPreferences
import com.gggateway.gateway.ReleaseUpdateCoordinator
import com.gggateway.gateway.ReleaseUpdates
import com.gggateway.gateway.UpdatePreferenceStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

internal class AppUpdateChecker(context: Context, private val scope: CoroutineScope) {
    private val rawRepository = ProjectInfo.FORK_REPOSITORY.trim()
    private val rawVersion = context.installedPackageInfo().versionName.orEmpty()
    private val prefs = context.getSharedPreferences("gggateway-updates", Context.MODE_PRIVATE)
    private val coordinator = ReleaseUpdateCoordinator(
        source = ReleaseUpdates.create(rawRepository, rawVersion),
        repositoryUrl = ReleaseUpdates.repositoryUrl(rawRepository),
        store = SharedPreferencesUpdateStore(prefs),
    )

    val repositoryUrl: String? get() = coordinator.repositoryUrl
    val installedVersionText: String get() = coordinator.installedVersionText.orEmpty()
    val isEnabled: Boolean get() = coordinator.isEnabled
    val autoCheckEnabled: StateFlow<Boolean> get() = coordinator.autoCheckEnabled
    val activePrompt: StateFlow<ReleaseUpdateCoordinator.Prompt?> get() = coordinator.activePrompt
    val status: StateFlow<ReleaseUpdateCoordinator.Status> get() = coordinator.status

    fun setAutoCheckEnabled(enabled: Boolean) {
        scope.launch(Dispatchers.Main.immediate) {
            if (coordinator.setAutoCheckEnabled(enabled)) {
                coordinator.check(manual = false)
            }
        }
    }

    fun check(manual: Boolean = false, onResult: (ReleaseUpdateCoordinator.Status) -> Unit = {}) {
        scope.launch(Dispatchers.Main.immediate) {
            coordinator.check(manual = manual)
            onResult(coordinator.status.value)
        }
    }

    fun ignoreForSession(version: String) {
        scope.launch(Dispatchers.Main.immediate) {
            coordinator.ignoreForSession(version)
        }
    }

    fun skip(version: String) {
        scope.launch(Dispatchers.Main.immediate) {
            coordinator.skip(version)
        }
    }

    fun resetPreferences() {
        scope.launch(Dispatchers.Main.immediate) {
            coordinator.resetPreferences()
        }
    }

    private class SharedPreferencesUpdateStore(private val prefs: SharedPreferences) : UpdatePreferenceStore {
        override fun getAutoCheck(defaultValue: Boolean): Boolean = prefs.getBoolean("auto_check", defaultValue)
        override fun setAutoCheck(enabled: Boolean) = prefs.edit().putBoolean("auto_check", enabled).apply()
        override fun getLastCheckMillis(repository: String): Long = prefs.getLong("checked.$repository", 0L)
        override fun setLastCheckMillis(repository: String, millis: Long) = prefs.edit().putLong("checked.$repository", millis).apply()
        override fun getCachedVersion(repository: String): String? = prefs.getString("version.$repository", null)
        override fun setCachedVersion(repository: String, version: String) = prefs.edit().putString("version.$repository", version).apply()
        override fun getSkippedVersion(repository: String): String? = prefs.getString("skipped.$repository", null)
        override fun setSkippedVersion(repository: String, version: String) = prefs.edit().putString("skipped.$repository", version).apply()
        override fun clear() = prefs.edit().clear().apply()
    }
}
