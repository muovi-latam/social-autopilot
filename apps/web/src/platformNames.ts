/** How each platform's name is written; CSS capitalisation would give "Linkedin" and "Youtube". */
export const PLATFORM_NAMES: Record<string, string> = {
  instagram: 'Instagram',
  facebook: 'Facebook',
  x: 'X',
  youtube: 'YouTube',
  linkedin: 'LinkedIn',
  tiktok: 'TikTok',
};

export const platformName = (platform: string): string => PLATFORM_NAMES[platform] ?? platform;
