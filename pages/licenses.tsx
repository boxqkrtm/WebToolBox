import Link from 'next/link'

import UtilsLayout from '@/components/layout/UtilsLayout'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { useI18n } from '@/lib/i18n/i18nContext'

type ThirdPartyComponent = {
  name: string
  license: string
  website: string
  source: string
  note?: string
}

const THIRD_PARTY_COMPONENTS: ThirdPartyComponent[] = [
  {
    name: 'FFmpeg n5.1.4 (royalty-free WebAssembly core)',
    license: 'LGPL v2.1 or later (no GPL or nonfree components)',
    website: 'https://ffmpeg.org',
    source: 'https://github.com/boxqkrtm/WebToolBox/tree/main/scripts/ffmpeg-wasm',
  },
  {
    name: 'libvpx, Opus, Vorbis, Ogg, libwebp, zlib (linked into the FFmpeg core)',
    license: 'BSD-3-Clause / zlib',
    website: 'https://www.webmproject.org',
    source: 'https://github.com/ffmpegwasm',
  },
  {
    name: 'ffmpeg.wasm (@ffmpeg/ffmpeg, @ffmpeg/util)',
    license: 'MIT',
    website: 'https://ffmpegwasm.netlify.app',
    source: 'https://github.com/ffmpegwasm/ffmpeg.wasm',
  },
  {
    name: 'Mediabunny',
    license: 'MPL-2.0',
    website: 'https://mediabunny.dev',
    source: 'https://github.com/Vanilagy/mediabunny',
  },
  {
    name: 'Gifsicle',
    license: 'GPL v2.0',
    website: 'https://www.lcdf.org/gifsicle/',
    source: 'https://github.com/kohler/gifsicle',
  },
  {
    name: 'gifsicle-wasm-browser',
    license: 'MIT',
    website: 'https://renzhezhilu.github.io/gifsicle-wasm-browser/',
    source: 'https://github.com/renzhezhilu/gifsicle-wasm-browser',
  },
]

export default function LicensesPage() {
  const { t } = useI18n()

  return (
    <UtilsLayout
      title={t('common.licenses.title')}
      description={t('common.licenses.description')}
    >
      <div className="mx-auto max-w-3xl space-y-5">
        <p className="text-sm text-muted-foreground">
          {t('common.licenses.runtimeNote')}
        </p>

        {THIRD_PARTY_COMPONENTS.map((component) => (
          <Card key={component.name}>
            <CardHeader className="pb-3">
              <CardTitle className="text-base">{component.name}</CardTitle>
              <CardDescription>
                {t('common.licenses.licenseLabel')}: {component.license}
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-wrap gap-4 text-sm">
              <a
                href={component.website}
                target="_blank"
                rel="noopener noreferrer"
                className="text-primary hover:underline"
              >
                {t('common.licenses.websiteLabel')}
              </a>
              <a
                href={component.source}
                target="_blank"
                rel="noopener noreferrer"
                className="text-primary hover:underline"
              >
                {t('common.licenses.sourceLabel')}
              </a>
            </CardContent>
          </Card>
        ))}

        <p className="text-sm text-muted-foreground">
          <Link
            href="https://github.com/boxqkrtm/WebToolBox/blob/main/LICENSE"
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary hover:underline"
          >
            LICENSE
          </Link>
        </p>
      </div>
    </UtilsLayout>
  )
}
