plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Each GitHub Actions run gets a higher number → newer versionCode → update detected.
val buildNumber = (System.getenv("GITHUB_RUN_NUMBER") ?: "1").toInt()

android {
    namespace = "com.sidtech.automationsuite"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.sidtech.automationsuite"
        minSdk = 24
        targetSdk = 34
        versionCode = buildNumber
        versionName = "1.0.$buildNumber"
        buildConfigField("String", "UPDATE_JSON_URL",
            "\"https://github.com/sidtech366/ab/releases/latest/download/version.json\"")
    }

    // Fixed key from GitHub Secrets (decoded by the workflow) so every new APK installs over the old one.
    val ks = rootProject.file("keystore/suite.jks")
    val ksPass = System.getenv("SIGNING_PASSWORD")
    val hasKey = ks.exists() && !ksPass.isNullOrEmpty()
    signingConfigs {
        if (hasKey) create("fixed") {
            storeFile = ks
            storePassword = ksPass
            keyAlias = "suite"
            keyPassword = ksPass
        }
    }

    buildTypes {
        getByName("debug") { if (hasKey) signingConfig = signingConfigs.getByName("fixed") }
        getByName("release") {
            isMinifyEnabled = false
            if (hasKey) signingConfig = signingConfigs.getByName("fixed")
        }
    }
    buildFeatures { buildConfig = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.webkit:webkit:1.11.0")
    implementation("androidx.work:work-runtime-ktx:2.9.1")
    implementation("androidx.biometric:biometric:1.1.0")
}
