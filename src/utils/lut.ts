export interface CubeLut {
  size: number;
  data: Uint8Array;
  domainMin: [number, number, number];
  domainMax: [number, number, number];
  title?: string;
}

type Vec3 = [number, number, number];

const MAX_LUT_SIZE = 128;

function parseVec3(
  tokens: string[],
  keyword: string,
  lineNumber: number,
): Vec3 {
  if (tokens.length !== 4) {
    throw new Error(`第 ${lineNumber} 行的 ${keyword} 需要 3 个数值`);
  }

  const values = tokens.slice(1).map(Number);
  if (values.some((value) => !Number.isFinite(value))) {
    throw new Error(`第 ${lineNumber} 行的 ${keyword} 包含无效数值`);
  }
  return values as Vec3;
}

/** 解析 Adobe .cube 3D LUT；数据按 R、G、B 顺序填入三维纹理。 */
export function parseCubeLut(source: string): CubeLut {
  let size = 0;
  let data: Uint8Array | null = null;
  let entryCount = 0;
  let domainMin: Vec3 = [0, 0, 0];
  let domainMax: Vec3 = [1, 1, 1];
  let title: string | undefined;

  const lines = source.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const lineNumber = lineIndex + 1;
    const line = lines[lineIndex].split("#", 1)[0].trim();
    if (!line) continue;

    const tokens = line.split(/\s+/);
    const keyword = tokens[0].toUpperCase();

    if (keyword === "TITLE") {
      title = line.slice(tokens[0].length).trim().replace(/^"|"$/g, "");
      continue;
    }
    if (keyword === "LUT_1D_SIZE") {
      throw new Error("暂不支持 1D LUT，请选择 3D .cube 文件");
    }
    if (keyword === "LUT_3D_SIZE") {
      if (size || tokens.length !== 2) {
        throw new Error(`第 ${lineNumber} 行的 LUT_3D_SIZE 无效`);
      }
      size = Number(tokens[1]);
      if (!Number.isInteger(size) || size < 2 || size > MAX_LUT_SIZE) {
        throw new Error(`LUT 尺寸需为 2–${MAX_LUT_SIZE} 的整数`);
      }
      data = new Uint8Array(size * size * size * 4);
      continue;
    }
    if (keyword === "DOMAIN_MIN" || keyword === "DOMAIN_MAX") {
      const value = parseVec3(tokens, keyword, lineNumber);
      if (keyword === "DOMAIN_MIN") domainMin = value;
      else domainMax = value;
      continue;
    }

    if (!size || !data) {
      throw new Error(`第 ${lineNumber} 行之前缺少 LUT_3D_SIZE`);
    }
    if (tokens.length !== 3) {
      throw new Error(`第 ${lineNumber} 行不是有效的 RGB 数据`);
    }

    const expectedEntries = size * size * size;
    if (entryCount >= expectedEntries) {
      throw new Error("LUT 数据行数多于 LUT_3D_SIZE 声明的数量");
    }

    for (let channel = 0; channel < 3; channel += 1) {
      const value = Number(tokens[channel]);
      if (!Number.isFinite(value)) {
        throw new Error(`第 ${lineNumber} 行包含无效 RGB 数值`);
      }
      data[entryCount * 4 + channel] = Math.round(
        Math.min(1, Math.max(0, value)) * 255,
      );
    }
    data[entryCount * 4 + 3] = 255;
    entryCount += 1;
  }

  if (!size || !data) {
    throw new Error("文件中没有 LUT_3D_SIZE，无法识别为 3D LUT");
  }
  if (entryCount !== size * size * size) {
    throw new Error(
      `LUT 数据不完整：应有 ${size * size * size} 行，实际为 ${entryCount} 行`,
    );
  }
  for (let channel = 0; channel < 3; channel += 1) {
    if (domainMax[channel] <= domainMin[channel]) {
      throw new Error("DOMAIN_MAX 必须大于 DOMAIN_MIN");
    }
  }

  return { size, data, domainMin, domainMax, title };
}
