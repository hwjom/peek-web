import path from 'node:path';
import { fileURLToPath } from 'node:url';
import HtmlWebpackPlugin from 'html-webpack-plugin';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 普通子应用 Webpack 配置：umd 输出 + 固定 publicPath 供基座跨端口加载
export default {
  mode: 'development',
  entry: './src/main.jsx',
  devtool: 'eval-source-map',
  output: {
    path: path.resolve(__dirname, 'dist'),
    publicPath: 'http://localhost:7321/',
    library: 'zero-a',
    libraryTarget: 'umd',
    chunkLoadingGlobal: 'webpackJsonp_zero_a',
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
    port: 7321,
    historyApiFallback: true,
    hot: false,
    liveReload: false,
    headers: { 'Access-Control-Allow-Origin': '*' },
  },
};