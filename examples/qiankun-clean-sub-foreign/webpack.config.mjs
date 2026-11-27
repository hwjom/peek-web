import path from 'node:path';
import { fileURLToPath } from 'node:url';
import HtmlWebpackPlugin from 'html-webpack-plugin';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 外来子应用：普通 Webpack 配置，无 peek 插件、无适配器依赖
export default {
  mode: 'development',
  entry: './src/main.jsx',
  devtool: 'eval-source-map',
  output: {
    path: path.resolve(__dirname, 'dist'),
    publicPath: 'http://localhost:7222/',
    library: 'qc-foreign',
    libraryTarget: 'umd',
    chunkLoadingGlobal: 'webpackJsonp_qc_foreign',
    globalObject: 'window',
    clean: true,
  },
  module: {
    rules: [
      {
        test: /\.jsx?$/,
        exclude: /node_modules/,
        use: {
          loader: 'babel-loader',
          options: {
            presets: [
              ['@babel/preset-env', { targets: 'defaults' }],
              ['@babel/preset-react', { runtime: 'automatic', development: true }],
            ],
          },
        },
      },
      { test: /\.css$/, use: ['style-loader', 'css-loader'] },
    ],
  },
  resolve: { extensions: ['.js', '.jsx'] },
  plugins: [new HtmlWebpackPlugin({ template: 'public/index.html' })],
  devServer: {
    port: 7222,
    historyApiFallback: true,
    hot: false,
    liveReload: false,
    headers: { 'Access-Control-Allow-Origin': '*' },
  },
};