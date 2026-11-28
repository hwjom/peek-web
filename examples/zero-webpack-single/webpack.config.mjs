import path from 'node:path';
import { fileURLToPath } from 'node:url';
import HtmlWebpackPlugin from 'html-webpack-plugin';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 普通 Webpack+TS 配置：ts-loader 剥类型 -> babel 做 JSX 转换（jsx-source 默认开发态注入）
// 无任何定位插件、无宏注入
export default {
  mode: 'development',
  entry: './src/main.tsx',
  devtool: 'eval-source-map',
  output: {
    path: path.resolve(__dirname, 'dist'),
    clean: true,
  },
  module: {
    rules: [
      {
        test: /\.tsx?$/,
        exclude: /node_modules/,
        // webpack loader 从右往左执行：先 ts-loader（jsx:preserve 剥类型），再 babel-loader
        use: [
          {
            loader: 'babel-loader',
            options: {
              presets: [
                ['@babel/preset-env', { targets: 'defaults' }],
                ['@babel/preset-react', { runtime: 'automatic', development: true }],
              ],
            },
          },
          { loader: 'ts-loader', options: { transpileOnly: true } },
        ],
      },
      { test: /\.css$/, use: ['style-loader', 'css-loader'] },
    ],
  },
  resolve: { extensions: ['.ts', '.tsx', '.js'] },
  plugins: [new HtmlWebpackPlugin({ template: 'public/index.html' })],
  devServer: {
    port: 7310,
    historyApiFallback: true,
    hot: false,
    liveReload: false,
  },
};