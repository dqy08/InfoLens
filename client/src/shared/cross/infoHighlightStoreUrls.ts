/** Info Highlight 扩展在 Chrome Web Store / Edge Add-ons 的公开 listing 地址。 */
export const INFO_HIGHLIGHT_CHROME_STORE_URL =
    'https://chromewebstore.google.com/detail/gemajnklkebeikmfphiddpjfimahacdk';

export const INFO_HIGHLIGHT_EDGE_STORE_URL =
    'https://microsoftedge.microsoft.com/addons/detail/info-highlight/0RDCKDV93F5N';

export type InfoHighlightStoreKey = 'chrome' | 'edge';

const STORE_URLS: Record<InfoHighlightStoreKey, string> = {
    chrome: INFO_HIGHLIGHT_CHROME_STORE_URL,
    edge: INFO_HIGHLIGHT_EDGE_STORE_URL,
};

export function infoHighlightStoreUrl(key: InfoHighlightStoreKey): string {
    return STORE_URLS[key];
}

/** 绑定 intro 区「应用商店安装」按钮与浏览器下拉。 */
export function initIntroExtensionStorePicker(root: ParentNode | null | undefined): void {
    if (!root) return;
    const select = root.querySelector<HTMLSelectElement>('.intro-extension-store-picker');
    const link = root.querySelector<HTMLAnchorElement>('.intro-extension-store-btn');
    if (!select || !link) return;

    const apply = () => {
        const key = select.value === 'edge' ? 'edge' : 'chrome';
        link.href = infoHighlightStoreUrl(key);
    };

    select.addEventListener('change', apply);
    apply();
}
