fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        cc::Build::new()
            .file("native/av_player.m")
            .flag("-fobjc-arc")
            .compile("av_player");

        println!("cargo:rustc-link-lib=objc");
        for framework in [
            "Foundation",
            "AVFoundation",
            "AppKit",
            "CoreImage",
            "CoreMedia",
            "CoreVideo",
            "CoreGraphics",
            "QuartzCore",
        ] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
    }

    println!("cargo:rerun-if-changed=native/av_player.m");
    tauri_build::build()
}
