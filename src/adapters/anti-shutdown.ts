// Lazy import avoids loading provider/config modules during early setup.
export async function shutdownAntiResidents(): Promise<void> {
  try {
    const { closeAntiSession } = await import("./antigravity-adapter.ts");
    await closeAntiSession();
  } catch {
    console.warn("[Anti] 退出时未能确认全部常驻进程已清理。");
  }
}
