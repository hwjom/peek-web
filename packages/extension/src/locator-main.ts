/**
 * 注入式定位适配器产物入口：esbuild 打包为 dist/locator-main.js，
 * background 经 chrome.scripting.executeScript({ world: 'MAIN' }) 按需注入。
 */
import '@peek/dev-adapter-react/inject';