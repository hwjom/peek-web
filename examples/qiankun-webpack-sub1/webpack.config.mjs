import path from 'node:path';
import { fileURLToPath } from 'node:url';
import HtmlWebpackPlugin from 'html-webpack-plugin';
import { peekReactLocatorWebpack } from '@peek/dev-adapter-react/webpack';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// qiankun 子应用：umd 输出 + 固定 publicPath；peekReactLocatorWebpack 固化行号+注入宏
export default {
  mode: 'development',
  entry: './src/main.jsx',
  devtool: 'eval-source-map',
  output: {
    path: path.resolve(__dirname, 'dist'),
    publicPath: 'http://localhost:7211/',
    library: 'qkw-sub1',
    libraryTarget: 'umd',
    chunkLoadingGlobal: 'webpackJsonp_qkw_sub1',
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
  plugins: [
    peekReactLocatorWebpack(),
    new HtmlWebpackPlugin({ template: 'public/index.html' }),
  ],
  devServer: {
    port: 7211,
    historyApiFallback: true,
    hot: false,
    liveReload: false,
    headers: { 'Access-Control-Allow-Origin': '*' },
  },
};