export type DesktopModelState = "downloading" | "verifying" | "installed";

export type DesktopModelStatus = {
    slug: string;
    state: DesktopModelState;
    progress: number;
    message: string;
};

export type InstalledDesktopModel = {
    slug: string;
    archiveId: string;
    encryptedBytes: number;
    plaintextBytes: number;
    installedAt: string;
};

export type DesktopBridge = {
    isDesktop: true;
    installModel: (slug: string) => Promise<InstalledDesktopModel>;
    listInstalledModels: () => Promise<InstalledDesktopModel[]>;
    onModelStatus: (listener: (status: DesktopModelStatus) => void) => () => void;
};

export const desktopIpc = {
    installModel: "helios:model:install",
    listInstalledModels: "helios:model:list",
    modelStatus: "helios:model:status",
} as const;
