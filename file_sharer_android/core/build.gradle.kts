plugins { id("org.jetbrains.kotlin.jvm") }
kotlin { jvmToolchain(21) }
dependencies {
    implementation("com.google.code.gson:gson:2.11.0")
    testImplementation("junit:junit:4.13.2")
}
kotlin { compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) } }
java { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }

// Use the real website's protocol engine against the JVM test harness.
tasks.register<Exec>("browserInterop") {
    dependsOn(tasks.testClasses)
    val classpath = sourceSets.test.get().runtimeClasspath
    val launcher = layout.buildDirectory.file("interop/harness")
    doFirst {
        val java = javaToolchains.launcherFor {
            languageVersion.set(JavaLanguageVersion.of(21))
        }.get().executablePath.asFile.absolutePath
        fun quote(s: String) = "'" + s.replace("'", "'\\''") + "'"
        val script = launcher.get().asFile
        script.parentFile.mkdirs()
        script.writeText("#!/bin/sh\nexec ${quote(java)} -cp ${quote(classpath.asPath)} com.peerlink.core.ProtocolHarness \"\$@\"\n")
        check(script.setExecutable(true)) { "Could not create interop test launcher." }
        commandLine("node", rootProject.file("scripts/browser-interop.mjs"), script.absolutePath)
    }
}
