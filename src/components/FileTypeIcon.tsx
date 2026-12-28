import {
  File as FileIcon,
  FileArchive,
  FileAudio,
  FileCode2,
  FileImage,
  FileText,
  FileVideo,
  Package,
} from 'lucide-react';
import { getFileCategory } from '../lib/format';

interface FileTypeIconProps {
  mime: string;
  name: string;
  className?: string;
}

export function FileTypeIcon({ mime, name, className = 'h-4 w-4' }: FileTypeIconProps) {
  const category = getFileCategory(mime, name);

  switch (category) {
    case 'Image':
      return <FileImage className={className} aria-hidden="true" />;
    case 'Video':
      return <FileVideo className={className} aria-hidden="true" />;
    case 'Audio':
      return <FileAudio className={className} aria-hidden="true" />;
    case 'Archive':
      return <FileArchive className={className} aria-hidden="true" />;
    case 'Document':
      return <FileText className={className} aria-hidden="true" />;
    case 'Code':
      return <FileCode2 className={className} aria-hidden="true" />;
    case 'Installer':
      return <Package className={className} aria-hidden="true" />;
    default:
      return <FileIcon className={className} aria-hidden="true" />;
  }
}
