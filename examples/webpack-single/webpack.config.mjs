import path from 'node:path';
import { fileURLToPath } from 'node:url';
import HtmlWebpackPlugin from 'html-webpack-plugin';
import { peekReactLocatorWebpack } from '@peek/dev-adapter-react/webpack';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// peekReactLocatorWebpack() 一行接入：pre-loader 固化原始行号 + 注入 __PEEK_APP_ROOT__。
// babel-loader 仍保留（处理其余 JS/模块语法），但 JSX 行号已由 pre-loader 固化，不会被改坏。
export default {
  mode: 'development',
  entry: './src/main.jsx',
  devtool: 'eval-source-map',
  output: { path: path.resolve(__dirname, 'dist'), clean: true },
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
    port: 7200,
    historyApiFallback: true,
    hot: false,
    liveReload: false,
    headers: { 'Access-Control-Allow-Origin': '*' },
  },
};