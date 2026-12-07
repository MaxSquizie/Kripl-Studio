import { dialog } from "electron";

export interface FactoryNativeDialogs {
  pickExecutable(): Promise<string | null>;
  confirmInvocation(message: string, detail: string): Promise<boolean>;
  confirmHandoff(message: string, detail: string): Promise<boolean>;
}

const WARNING_DIALOG_OPTIONS = {
  type: "warning" as const,
  buttons: ["Approve", "Cancel"],
  defaultId: 1,
  cancelId: 1
};

export const electronNativeDialogs: FactoryNativeDialogs = {
  async pickExecutable(): Promise<string | null> {
    const result = await dialog.showOpenDialog({
      title: "Select verification executable",
      properties: ["openFile"]
    });
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0] ?? null;
  },

  async confirmInvocation(message: string, detail: string): Promise<boolean> {
    const result = await dialog.showMessageBox({
      ...WARNING_DIALOG_OPTIONS,
      title: "Kripl Factory",
      message,
      detail
    });
    return result.response === 0;
  },

  async confirmHandoff(message: string, detail: string): Promise<boolean> {
    const result = await dialog.showMessageBox({
      ...WARNING_DIALOG_OPTIONS,
      title: "Kripl Factory",
      message,
      detail
    });
    return result.response === 0;
  }
};