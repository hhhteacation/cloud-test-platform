import type { RegisteredXcodeTemplate } from '../xcode-catalog.js'

// Administrator-registered input snapshot; build/security gates remain pending. This is NOT permission to build or run.
export const videoStabilizerTemplate: RegisteredXcodeTemplate = {
  "id": "video-stabilizer-demo",
  "name": "VideoStabilizerDemo · 受控 Manifest 模板",
  "version": "manifest-v1-20261012",
  "rootRelativePath": "video-stabilizer/manifest-v1",
  "projectRelativePath": "VideoStabilizerDemo.xcodeproj",
  "scheme": "ImageRefinerDemo",
  "configuration": "Debug",
  "bundleId": "com.morphoinc.VideoStabilizerDemoAPO",
  "protocolId": "morpho-stabilizer-manifest-v1",
  "sdkName": "VideoPostProcessorSDK.framework",
  "sdkVersion": "2.0.12 · 20261009",
  "resourcePaths": [
    "VideoStabilizerDemo/Bytedance_G2.bin",
    "VideoStabilizerDemo/g2_eis_calibration.bin",
    "VideoStabilizerDemo/morpho_ldc.bin",
    "VideoStabilizerDemo/morpho_video_denoiser_setting.xml",
    "VideoStabilizerDemo/morpho_video_wdr_setting.xml"
  ],
  "files": [
    {
      "path": "VideoPostProcessorSDK.framework/Headers/VideoPostProcessorSDK.h",
      "sizeBytes": 5945,
      "sha256": "fb561fddc1e5cc86e35edd4e0cdefdb686e0a56ef34b8a2ea1deed0145925de5"
    },
    {
      "path": "VideoPostProcessorSDK.framework/Info.plist",
      "sizeBytes": 780,
      "sha256": "ef43cb31aa587956639a151f10a6307543e6504884da7c0f061dbb6398cfd698"
    },
    {
      "path": "VideoPostProcessorSDK.framework/Modules/module.modulemap",
      "sizeBytes": 123,
      "sha256": "052aee62f0d8150fff460df4b66124d9bfc5903f8e6357d868ebaf3d6f3ad180"
    },
    {
      "path": "VideoPostProcessorSDK.framework/VideoPostProcessorSDK",
      "sizeBytes": 11166016,
      "sha256": "9560070e8ef4f87fc3f53d329565be72a5ab2b6b81331c0cd3d416513a53b79a"
    },
    {
      "path": "VideoStabilizerDemo.xcodeproj/project.pbxproj",
      "sizeBytes": 20005,
      "sha256": "0135520b27c1f6c752734c77dc8d81663e8cc7b3c40d830aac34204c03b97304"
    },
    {
      "path": "VideoStabilizerDemo.xcodeproj/project.xcworkspace/contents.xcworkspacedata",
      "sizeBytes": 135,
      "sha256": "7f3b00b5c3fdb45242d7b87e1e5c4e25d1fa8129a16c94295ecc4e8ea2235c5f"
    },
    {
      "path": "VideoStabilizerDemo.xcodeproj/project.xcworkspace/xcshareddata/IDEWorkspaceChecks.plist",
      "sizeBytes": 238,
      "sha256": "dfa0f9bb85b95ccba9c6811adadf8cb407fb5d52088e89db83ebc308ec448542"
    },
    {
      "path": "VideoStabilizerDemo.xcodeproj/xcshareddata/xcschemes/ImageRefinerDemo.xcscheme",
      "sizeBytes": 2991,
      "sha256": "c112a14d7ae3340aa8723317a5dbbef9b03f6f8131864818797d20d00e2bc569"
    },
    {
      "path": "VideoStabilizerDemo.xcworkspace/contents.xcworkspacedata",
      "sizeBytes": 165,
      "sha256": "dddc4deab04f10ba2471f4387f6021f9a7ae42682ed65b538d7e5ba372317385"
    },
    {
      "path": "VideoStabilizerDemo.xcworkspace/xcshareddata/IDEWorkspaceChecks.plist",
      "sizeBytes": 238,
      "sha256": "dfa0f9bb85b95ccba9c6811adadf8cb407fb5d52088e89db83ebc308ec448542"
    },
    {
      "path": "VideoStabilizerDemo/AppDelegate.h",
      "sizeBytes": 182,
      "sha256": "4d7241bc8a3e828f5244420f1bbff2fe0d137d5ac61adf0f3be99604a8d6e969"
    },
    {
      "path": "VideoStabilizerDemo/AppDelegate.m",
      "sizeBytes": 2190,
      "sha256": "019c835decde9624ffd55ae47648e2718cbebcad4190b0cd9421454fd967edde"
    },
    {
      "path": "VideoStabilizerDemo/Assets.xcassets/AccentColor.colorset/Contents.json",
      "sizeBytes": 123,
      "sha256": "9af65086fa30b49252fae1a1225731691de794f7775af74d71befeb507d12b7c"
    },
    {
      "path": "VideoStabilizerDemo/Assets.xcassets/AppIcon.appiconset/Contents.json",
      "sizeBytes": 177,
      "sha256": "554c06afb2bf81e3af423161e55281ea25575759a2d2d8c63229d4981d89bd0b"
    },
    {
      "path": "VideoStabilizerDemo/Assets.xcassets/Contents.json",
      "sizeBytes": 63,
      "sha256": "0fd49ba3c3585c709678e0046a821c3c60685ec7063720d30d3a3448be3a208b"
    },
    {
      "path": "VideoStabilizerDemo/Base.lproj/LaunchScreen.storyboard",
      "sizeBytes": 1665,
      "sha256": "1c958c5c65f324959b05c02f170004f3f5aad29e9ca0c2545767efd5b6b15616"
    },
    {
      "path": "VideoStabilizerDemo/Base.lproj/Main.storyboard",
      "sizeBytes": 1598,
      "sha256": "6d0e4a0ae2a54644ee3a20522eee5b5b7652f26eea7f69b1c084923970566d29"
    },
    {
      "path": "VideoStabilizerDemo/Bytedance_G2.bin",
      "sizeBytes": 73,
      "sha256": "6f9157a30cb2df8609cd75be646114b3f80e13eca2f733716c71f5fa6347a8da"
    },
    {
      "path": "VideoStabilizerDemo/Info.plist",
      "sizeBytes": 1201,
      "sha256": "aab85647f2403246842a77ae927a8b446a88dfa76d53777bee771234e8465430"
    },
    {
      "path": "VideoStabilizerDemo/SceneDelegate.h",
      "sizeBytes": 235,
      "sha256": "c43470b39adc12f477941d43d616211886ac4047148cf9ba461d3b9d0f5ccb1f"
    },
    {
      "path": "VideoStabilizerDemo/SceneDelegate.m",
      "sizeBytes": 2367,
      "sha256": "66550546e8eb456695f1b57a81fcb3364c24054278c93808503a65fda4901cb3"
    },
    {
      "path": "VideoStabilizerDemo/VSDManifestRunner.h",
      "sizeBytes": 1719,
      "sha256": "4436c8a5cdc6042b3fe6af0aae33d1242e76b4616b3a557a83f8cfd3300b243d"
    },
    {
      "path": "VideoStabilizerDemo/VSDManifestRunner.m",
      "sizeBytes": 19701,
      "sha256": "bb1dbd73e5f1d2541a38eb9e05eaa080eef5f34f48c15c580c2307a10497fba4"
    },
    {
      "path": "VideoStabilizerDemo/ViewController.h",
      "sizeBytes": 298,
      "sha256": "6a08144be241016b0d60908755fd3139586993145c6bc6707a6f50ac3eb6ecdf"
    },
    {
      "path": "VideoStabilizerDemo/ViewController.m",
      "sizeBytes": 3089,
      "sha256": "e02eb3bda8c9e6a7d922345034f3a227df17cc224a7e92f90c27870c5c09a99b"
    },
    {
      "path": "VideoStabilizerDemo/g2_eis_calibration.bin",
      "sizeBytes": 221,
      "sha256": "169774ad5b83302a805250f627d6b36f321272cc9f15bd500b0c2a1f6a594cd6"
    },
    {
      "path": "VideoStabilizerDemo/main.m",
      "sizeBytes": 446,
      "sha256": "9536779c61c862b89326a0f64b7c84bf41a487c9b8e8f34b23b80b202871e2fc"
    },
    {
      "path": "VideoStabilizerDemo/morpho_ldc.bin",
      "sizeBytes": 105,
      "sha256": "0861d166fe9760b1cd089d67da2cc78da7fb19dd4a74404e6b759f2fc7b3b430"
    },
    {
      "path": "VideoStabilizerDemo/morpho_video_denoiser_setting.xml",
      "sizeBytes": 2544,
      "sha256": "5dddffefc1c50573e1eb08fa246ff1dcd11dbcd07842260737d01021d6ef7c57"
    },
    {
      "path": "VideoStabilizerDemo/morpho_video_wdr_setting.xml",
      "sizeBytes": 3323,
      "sha256": "59068f353838db56b5175e98325d1b1f1cdc13d4517134a976ac1c6b273d4bea"
    }
  ]
}
