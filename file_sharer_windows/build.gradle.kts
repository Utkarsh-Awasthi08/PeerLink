plugins {
    kotlin("jvm") version "2.1.20"
    application
}
kotlin { jvmToolchain(21); compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) } }
java { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
val os = System.getProperty("os.name").lowercase()
val arch = System.getProperty("os.arch").lowercase()
val platform = when {
    os.startsWith("windows") -> "windows"
    os.startsWith("mac") -> "macos"
    os.startsWith("linux") -> "linux"
    else -> error("Unsupported desktop OS")
}
val cpu = when(arch) { "amd64", "x86_64" -> "x86_64"; "aarch64", "arm64" -> "aarch64"; else -> error("Unsupported CPU architecture: $arch") }
dependencies {
    implementation(project(":core"))
    implementation("com.google.code.gson:gson:2.11.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    // Select just the native library for the build/run host.
    implementation("dev.onvoid.webrtc:webrtc-java:0.20.0") { isTransitive = false }
    runtimeOnly("dev.onvoid.webrtc:webrtc-java:0.20.0:$platform-$cpu") { isTransitive = false }
    testImplementation("junit:junit:4.13.2")
}
application { mainClass.set("com.peerlink.windows.MainKt"); applicationName = "PeerLink" }

tasks.jar { archiveFileName.set("PeerLinkWindows.jar") }

tasks.register<Sync>("packageInput") {
    dependsOn(tasks.jar)
    from(tasks.jar)
    from(configurations.runtimeClasspath)
    into(layout.buildDirectory.dir("package-input"))
}
