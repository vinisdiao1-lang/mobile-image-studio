# 密码象 · AI 生图

在手机或桌面浏览器打开 [密码象（腾讯云）](https://new.linlangai88.cn/mobile-image-studio/)，填入 API Key，选择模型后提交提示词。模型旁显示每张图的参考积分。[GitHub Pages 版](https://vinisdiao1-lang.github.io/mobile-image-studio/) 也可访问。

每次提交会新增一个任务。上一张图生成时，可以修改提示词或参数并继续提交。各任务独立显示状态、结果和下载按钮，也可用任务 ID 继续查询。

在电脑上将图片拖入生成表单，或在手机上点「＋ 参考图」从相册选择。参考图文件和公网 HTTP(S) 链接合计最多 6 张。浏览器将图片长边缩至最多 1600 像素，提交时生成供生图服务读取的临时链接，1 小时后失效。

Key 保存在当前浏览器，可在设置中更换或清除。创作记录和留存图片保存在腾讯云，使用同一 Key 可跨设备查看。点「管理任务」，勾选任务后可删除该站的创作记录和图片。

顶部显示与任务看板使用同一账单接口的剩余积分。设置 Key、切换视图和返回页面时会查询，页面可见时每 20 秒更新，也可点余额手动刷新。点击「任务看板」在站内打开任务中心并沿用已保存的 Key。

## 本地运行

使用 Node.js 22 或更高版本。Sharp 用于后台生成 WebP 缩略图。

```sh
npm ci
npm run check
npm start
```

访问 `http://127.0.0.1:4317/`。

## 发布

腾讯云发布时，将 `site/` 发布为 `/var/www/mobile-image-studio/` 下的新版本目录，并将 `current` 链接切到该版本。Nginx 通过 `deploy/mobile-image-api.conf` 里的路径提供页面和同域 API。仅修改前端时，无需重启 API 服务。

修改 API 时，在腾讯云同步 `server.mjs`、`archive.mjs`、`previews.mjs`、`scripts/`、依赖清单和 `site/models.js` 到 `/home/ubuntu/mobile-image-studio/`。运行 `npm ci --omit=dev` 后重启 `mobile-image-studio.service`。数据库位于该目录下的 `.studio-data/`。代理监听本地 4317 端口，由 `new.linlangai88.cn` 的 `/mobile-image-api/` 路由提供 HTTPS。

## 图片留存

列表每页加载 16 条记录，按设备像素密度选择 384、640 或 960 像素 WebP。点击大图、下载、复制图片和添加参考图时使用原图。原图仍保存在 SQLite，WebP 是可重新生成的文件。

在本地对 SQLite 快照提前生成 WebP。

```sh
node scripts/prepare-previews.mjs archive /path/to/archive.sqlite /path/to/webp
```

`STUDIO_PREVIEW_DIR` 配置缩略图目录。本地默认使用 `.studio-data/previews`。生产环境用 `STUDIO_PREVIEW_ACCEL=1` 将已鉴权的文件请求交给 Nginx 的 `/_studio-previews/` 内部位置。该位置可指向本地目录或以后配置的私有媒体源站。更换媒体源时保留 API 的账户校验，并在服务器端管理源站凭据。

在腾讯云创建缩略图目录时，属主使用应用账户，属组使用 Nginx 工作进程的组，并设置 setgid 让新文件继承该组。

```sh
sudo install -d -o ubuntu -g www-data -m 2750 /var/lib/mobile-image-studio/previews
```

迁入已有的缩略图后，以 root 保证子目录的属组为 `www-data`、目录权限为 `2750`、WebP 文件权限为 `640`。

推送 `main` 后，GitHub Actions 将 `site/` 发布到 GitHub Pages。浏览器按域名保存 Key，切换域名时需重新设置一次。
