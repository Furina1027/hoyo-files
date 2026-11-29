/**
 * public/ 目录静态资源的 base 感知 URL。
 * 模板里硬编码的 '/images/...' 是根绝对路径, 子路径部署 (GitHub Pages 项目站点)
 * 下 vite 不会重写, 会 404; 统一走这里拼 BASE_URL。
 */
export function assetUrl(path: string): string {
  return import.meta.env.BASE_URL.replace(/\/$/, '') + '/' + path.replace(/^\//, '')
}
