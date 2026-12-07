export const VIEW_MODE_PARAM = 6243;

export function isViewModeValue(value: unknown): value is 0 | 2 | 3 | 4 | 5 | 12 {
  return value === 0 || value === 2 || value === 3 || value === 4 || value === 5 || value === 12;
}

export function isViewModeWriteTarget(model?: string, stationModel?: string): boolean {
  const camera = model?.toUpperCase();
  return stationModel?.toUpperCase() === "T9000" && (camera === "T8425" || camera === "T8416" || camera === "T8214");
}

export function isViewModeValueForModel(model: string, value: unknown): boolean {
  switch (model.toUpperCase()) {
    case "T8425":
    case "T8416":
      return value === 0 || value === 12;
    case "T8214":
      return isViewModeValue(value) && value !== 0;
    default:
      return false;
  }
}
