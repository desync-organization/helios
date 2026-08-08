type HeliosInstalledDesktopModel = {
    slug: string;
    archiveId: string;
    encryptedBytes: number;
    plaintextBytes: number;
    installedAt: string;
};

type HeliosDesktopModelStatus = {
    slug: string;
    state: "downloading" | "verifying" | "installed";
    progress: number;
    message: string;
};

interface Window {
    heliosDesktop?: {
        isDesktop: true;
        installModel: (slug: string) => Promise<HeliosInstalledDesktopModel>;
        listInstalledModels: () => Promise<HeliosInstalledDesktopModel[]>;
        onModelStatus: (listener: (status: HeliosDesktopModelStatus) => void) => () => void;
    };
}
