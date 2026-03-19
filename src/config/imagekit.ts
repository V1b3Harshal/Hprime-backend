// =================================================================
// IMAGEKIT IMAGE OPTIMIZATION INTEGRATION (Backend)
// Free tier: 20GB bandwidth/month
// ImageKit: https://imagekit.io
// =================================================================

import ImageKit from 'imagekit';
import { logger } from '../utils/logger';

export interface ImageKitConfig {
  publicKey: string;
  privateKey: string;
  urlEndpoint: string;
}

export interface ImageTransformationOptions {
  width?: number;
  height?: number;
  quality?: number;
  format?: 'jpg' | 'png' | 'webp' | 'avif';
  crop?: 'maintain_ratio' | 'force';
  blur?: number;
  grayscale?: boolean;
  dpr?: number;
  focus?: 'center' | 'top' | 'left' | 'right' | 'bottom';
  overlayImage?: string;
  overlayFocus?: 'center' | 'top' | 'left' | 'right' | 'bottom';
  overlayX?: number;
  overlayY?: number;
}

class ImageKitService {
  private static instance: ImageKitService;
  private imagekit: ImageKit | null = null;
  private isInitialized = false;

  private constructor() { }

  public static getInstance(): ImageKitService {
    if (!ImageKitService.instance) {
      ImageKitService.instance = new ImageKitService();
    }
    return ImageKitService.instance;
  }

  public init(): void {
    if (this.isInitialized) {
      logger.warn('ImageKit already initialized');
      return;
    }

    try {
      const publicKey = process.env.IMAGEKIT_PUBLIC_KEY;
      const privateKey = process.env.IMAGEKIT_PRIVATE_KEY;
      const urlEndpoint = process.env.IMAGEKIT_URL_ENDPOINT;

      if (!publicKey || !privateKey || !urlEndpoint) {
        logger.warn('ImageKit configuration missing, skipping initialization');
        return;
      }

      this.imagekit = new ImageKit({
        publicKey,
        privateKey,
        urlEndpoint
      });

      this.isInitialized = true;
      logger.info('ImageKit initialized successfully');

    } catch (error) {
      logger.error('Failed to initialize ImageKit:', error);
    }
  }

  public getClient(): ImageKit | null {
    return this.imagekit;
  }

  /**
   * Upload an image to ImageKit
   */
  public async uploadImage(file: Buffer | string, fileName: string, folder: string = '/user_avatars'): Promise<string | null> {
    if (!this.imagekit) {
      logger.warn('ImageKit not initialized, cannot upload image');
      return null;
    }

    try {
      const response = await this.imagekit.upload({
        file, // Buffer or base64 string
        fileName,
        folder,
        useUniqueFileName: true
      });
      return response.url;
    } catch (error) {
      logger.error('Failed to upload image to ImageKit:', error);
      throw error;
    }
  }

  /**
   * Delete an image from ImageKit
   */
  public async deleteImage(fileId: string): Promise<void> {
    if (!this.imagekit) return;
    try {
      await this.imagekit.deleteFile(fileId);
      logger.info(`Deleted image from ImageKit: ${fileId}`);
    } catch (error) {
      logger.error('Failed to delete image from ImageKit:', error);
      // Don't throw, just log
    }
  }

  /**
   * Delete an image from ImageKit by URL
   * This is a best-effort attempt since we need to find the fileId first
   */
  public async deleteImageByUrl(url: string): Promise<void> {
    const endpoint = process.env.IMAGEKIT_URL_ENDPOINT;
    if (!this.imagekit || !endpoint || !url.includes(endpoint)) return;

    try {
      // Extract filename from URL
      // Example: https://ik.imagekit.io/your_imagekit_id/user_avatars/filename.jpg
      const urlParts = url.split('/');
      const fileName = urlParts[urlParts.length - 1];

      // Remove query parameters if any
      const cleanFileName = fileName.split('?')[0];

      // Search for the file to get its ID
      const files = await this.imagekit.listFiles({
        name: cleanFileName,
        limit: 1
      });

      if (files && files.length > 0) {
        const file = files[0];
        if ('fileId' in file && file.fileId) {
          await this.deleteImage(file.fileId);
        }
      }
    } catch (error) {
      logger.error('Failed to delete image by URL:', error);
    }
  }

  /**
   * Generate optimized URL for an image (Proxy URL generation)
   */
  public getOptimizedUrl(imagePath: string, options: ImageTransformationOptions = {}): string {
    if (!this.imagekit) {
      return imagePath; // Return original if not initialized
    }

    // If it's already an ImageKit URL, we can add transformation parameters
    // If it's an external URL (TMDB), we can use ImageKit as a proxy if configured as a source

    // For now, simple implementation
    return this.imagekit.url({
      src: imagePath,
      transformation: [{
        height: options.height ? String(options.height) : undefined,
        width: options.width ? String(options.width) : undefined,
        quality: options.quality ? String(options.quality) : undefined,
        format: options.format
      } as any] // Type casting as SDK types might be strict
    });
  }


  public getMoviePosterUrl(posterPath: string, options: ImageTransformationOptions = {}): string {
    return this.getOptimizedUrl(posterPath, options);
  }

  public getBackdropUrl(backdropPath: string, options: ImageTransformationOptions = {}): string {
    return this.getOptimizedUrl(backdropPath, options);
  }

  public getVideoThumbnailUrl(thumbnailPath: string, options: ImageTransformationOptions = {}): string {
    return this.getOptimizedUrl(thumbnailPath, options);
  }

  public getStatus(): { initialized: boolean; endpoint: string | undefined } {
    return {
      initialized: this.isInitialized,
      endpoint: process.env.IMAGEKIT_URL_ENDPOINT
    };
  }
}

export const imageKitService = ImageKitService.getInstance();
export default imageKitService;