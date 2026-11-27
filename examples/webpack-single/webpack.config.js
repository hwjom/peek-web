const path = require('node:path');
const webpack = require('webpack');
const HtmlWebpackPlugin = require('html-webpack-plugin');

// babel-loader + preset-react development:true 原生注入 jsx-source（__source 原始行列），
// 等价于 Vite 侧 peekReactLocator() 的效果，无需额外插件。
module.exports = {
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
    new HtmlWebpackPlugin({ template: 'public/index.html' }),
    new webpack.DefinePlugin({ __PEEK_APP_ROOT__: JSON.stringify(__dirname) }),
  ],
  devServer: {
    port: 7200,
    historyApiFallback: true,
    hot: false,
    liveReload: false,
    headers: { 'Access-Control-Allow-Origin': '*' },
  },
};