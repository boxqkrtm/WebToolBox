import { test, expect, type Page } from '@playwright/test';

test.describe('Language Detection Tests', () => {
  test.use({ colorScheme: 'light', locale: 'en-US' });

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await page.evaluate(() => {
      localStorage.clear();
    });
  });

  async function selectLanguage(page: Page, language: 'ko' | 'ja' | 'zh') {
    const optionLabel = language === 'ko' ? 'Korean' : language === 'ja' ? 'Japanese' : 'Chinese';
    await page.getByTestId('language-selector').click();
    await page.getByRole('option', { name: optionLabel }).click();
    await page.waitForTimeout(200);
  }

  test('should persist language selection across page navigation', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    await selectLanguage(page, 'ko');

    let selectedLanguage = await page.evaluate(() => localStorage.getItem('language'));
    expect(selectedLanguage).toBe('"ko"');
    await expect(page.locator('h1')).not.toHaveText('Web Utils');

    await page.goto('/category/etc');
    await page.waitForLoadState('networkidle');

    await page.goto('/');
    await page.waitForLoadState('networkidle');

    selectedLanguage = await page.evaluate(() => localStorage.getItem('language'));
    expect(selectedLanguage).toBe('"ko"');
  });

  test('should display English language by default', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    await expect(page.locator('h1')).toHaveText('Web Utils');
  });

  test('should keep a stored language over the browser language', async ({ page }) => {
    await page.evaluate(() => localStorage.setItem('language', '"ja"'));
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    const selectedLanguage = await page.evaluate(() => localStorage.getItem('language'));
    expect(selectedLanguage).toBe('"ja"');
  });

  test('should switch to Japanese language', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    await selectLanguage(page, 'ja');

    const selectedLanguage = await page.evaluate(() => localStorage.getItem('language'));
    expect(selectedLanguage).toBe('"ja"');
    await expect(page.locator('h1')).not.toHaveText('Web Utils');
  });

  test('should switch to Chinese language', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    await selectLanguage(page, 'zh');

    const selectedLanguage = await page.evaluate(() => localStorage.getItem('language'));
    expect(selectedLanguage).toBe('"zh"');
    await expect(page.locator('h1')).not.toHaveText('Web Utils');
  });

  test('should render translated studio controls instead of raw keys', async ({ page }) => {
    await page.goto('/utils/mp4-gif-studio');
    await page.waitForLoadState('networkidle');

    await selectLanguage(page, 'ko');

    await expect(page.locator('h1')).toHaveText('MP4, GIF Studio');
    await expect(
      page.getByRole('button', { name: '비디오, GIF 또는 WebP 업로드', exact: true })
    ).toBeVisible();
    await expect(
      page.getByText('파일은 브라우저 안에서만 처리되며 서버에 업로드되지 않습니다.', {
        exact: true,
      })
    ).toBeVisible();
  });
});

test.describe('First Visit Language Detection', () => {
  test.use({ colorScheme: 'light', locale: 'ko-KR' });

  test('should detect the browser language on first visit', async ({ page }) => {
    await page.goto('/');
    await page.evaluate(() => localStorage.clear());

    await page.goto('/');
    await page.waitForLoadState('networkidle');

    await expect(page.locator('h1')).toHaveText('웹 유틸');
    const selectedLanguage = await page.evaluate(() => localStorage.getItem('language'));
    expect(selectedLanguage).toBe('"ko"');
  });
});
