const path = require('node:path');
const webpack = require('webpack');
const HtmlWebpackPlugin = require('html-webpack-plugin');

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
    port: 7210,
    historyApiFallback: true,
    hot: false,
    liveReload: false,
    headers: { 'Access-Control-Allow-Origin': '*' },
  },
};