export const VIEW_MODE_PARAM = 6243;

export function isViewModeValue(value: unknown): value is 0 | 12 {
  return value === 0 || value === 12;
}

export function isViewModeWriteTarget(model: string, stationModel: string): boolean {
  return model.toUpperCase() === "T8425" && stationModel.toUpperCase() === "T9000";
}
