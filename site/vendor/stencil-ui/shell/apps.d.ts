/** The Stencil apps that share the chassis. */
export type AppId = 'cloud' | 'skills' | 'live' | 'admin' | 'build' | 'pass' | 'account';
interface AppInfo {
    /** Product name, as the switcher shows it. */
    name: string;
    /** Bare host (plus path) shown in mono under the name. */
    host: string;
    /** Absolute URL of the app. */
    href: string;
    /** One line on what the app is for. */
    description: string;
    /** Port of the app's dev server, where the switcher goes when the page itself runs locally. */
    port: number;
}
/** Public Stencil app metadata for the app picker. */
export declare const PUBLIC_APPS: Record<Exclude<AppId, 'admin'>, AppInfo>;
/** The staff-only app, kept separate so public vendor builds can omit it. */
export declare const ADMIN_APP: AppInfo;
/** Every Stencil app by id, including the staff app. */
export declare const APPS: Record<AppId, AppInfo>;
/** Public apps in switcher number-key order; unlaunched apps (`skills`, `live`) stay hidden from public bars. */
export declare const APP_ORDER: readonly (keyof typeof PUBLIC_APPS)[];
/** Where the app menu sends the reader for an app. */
export declare function appUrl(app: AppInfo): string;
/** The Stencil home page, where the mark and wordmark of every bar lead. */
export declare function stencilUrl(): string;
/** A page of the account site: sign-in, sign-out and the account settings. */
export declare function authUrl(path: string): string;
export {};
