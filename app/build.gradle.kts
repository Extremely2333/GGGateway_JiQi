import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

val releaseSigningValues = listOf("ANDROID_KEYSTORE_PATH", "ANDROID_KEYSTORE_PASSWORD", "ANDROID_KEY_ALIAS", "ANDROID_KEY_PASSWORD")
    .associateWith { providers.environmentVariable(it).orNull }
val devSigningValues = listOf("ANDROID_DEV_KEYSTORE_PATH", "ANDROID_DEV_KEYSTORE_PASSWORD", "ANDROID_DEV_KEY_ALIAS", "ANDROID_DEV_KEY_PASSWORD")
    .associateWith { providers.environmentVariable(it).orNull }
android {
    namespace = "com.gggateway.app"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.gggateway.app"
        minSdk = 29
        targetSdk = 36
        versionCode = 25
        versionName = "0.1.10"
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".dev"
        }
    }

    if (releaseSigningValues.values.all { !it.isNullOrBlank() }) {
        val releaseSigning = signingConfigs.create("sideLoadRelease") {
            storeFile = file(requireNotNull(releaseSigningValues["ANDROID_KEYSTORE_PATH"]))
            storePassword = releaseSigningValues["ANDROID_KEYSTORE_PASSWORD"]
            keyAlias = releaseSigningValues["ANDROID_KEY_ALIAS"]
            keyPassword = releaseSigningValues["ANDROID_KEY_PASSWORD"]
        }
        buildTypes.getByName("release").signingConfig = releaseSigning
    }

    if (devSigningValues.values.all { !it.isNullOrBlank() }) {
        val devSigning = signingConfigs.create("sideLoadDev") {
            storeFile = file(requireNotNull(devSigningValues["ANDROID_DEV_KEYSTORE_PATH"]))
            storePassword = devSigningValues["ANDROID_DEV_KEYSTORE_PASSWORD"]
            keyAlias = devSigningValues["ANDROID_DEV_KEY_ALIAS"]
            keyPassword = devSigningValues["ANDROID_DEV_KEY_PASSWORD"]
        }
        buildTypes.getByName("debug").signingConfig = devSigning
    }

    buildFeatures { compose = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    packaging.dex.useLegacyPackaging = true
    packaging.resources.excludes += setOf(
        "META-INF/INDEX.LIST",
        "META-INF/DEPENDENCIES",
        "META-INF/AL2.0",
        "META-INF/LGPL2.1",
        "META-INF/io.netty.versions.properties",
    )
}

kotlin {
    compilerOptions.jvmTarget.set(JvmTarget.JVM_17)
}

dependencies {
    implementation(project(":gateway"))
    implementation(platform("androidx.compose:compose-bom:2025.10.00"))
    implementation("androidx.activity:activity-compose:1.11.0")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-core:1.7.8")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.core:core-ktx:1.17.0")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.9.4")
    implementation("androidx.webkit:webkit:1.15.0")
}
