
import { userProfileService } from './userProfileService';
import { imageKitService } from '../config/imagekit';
import { posthogService } from '../config/posthog';
import sharp from 'sharp';

// Mock dependencies
jest.mock('../config/imagekit');
jest.mock('../config/posthog');
jest.mock('sharp');

// Mock private getDb method by overwriting the prototype or just mocking return if public
// Since getDb is private, we might need to cast to any or mock the database module if userProfileService imports it.
// userProfileService uses `this.getDb()`. 
// Let's mock the module level `getSupabase` or just spy checks.
// Actually, userProfileService imports `getSupabase` from `../config/supabase`.
jest.mock('../config/supabase', () => ({
    getSupabase: jest.fn()
}));

describe('UserProfileService', () => {

    beforeEach(() => {
        jest.clearAllMocks();
    });

    describe('updateAvatar', () => {
        it('should delete old avatar and upload new optimized avatar', async () => {
            const mockUserId = 'user123';
            const mockBuffer = Buffer.from('fake-image');
            const mockFileName = 'test.jpg';
            const mockOptimizedBuffer = Buffer.from('optimized-image');
            const mockNewUrl = 'https://ik.imagekit.io/test/user_avatars/test.webp';
            const mockOldAvtar = 'https://ik.imagekit.io/test/user_avatars/old.jpg';

            // Mock userProfileService.getOrCreateProfile to return profile with avatar
            // We can spy on it since it's a method on the same instance
            jest.spyOn(userProfileService, 'getOrCreateProfile').mockResolvedValue({
                id: '1',
                userId: mockUserId,
                avatar: mockOldAvtar,
                preferences: {} as unknown,
                watchPreferences: {} as unknown,
                createdAt: new Date(),
                updatedAt: new Date()
            });

            // Mock sharp
            const mockSharpInstance = {
                resize: jest.fn().mockReturnThis(),
                webp: jest.fn().mockReturnThis(),
                toBuffer: jest.fn().mockResolvedValue(mockOptimizedBuffer)
            };
            (sharp as unknown).mockReturnValue(mockSharpInstance);

            // Mock imageKitService
            (imageKitService.uploadImage as jest.Mock).mockResolvedValue(mockNewUrl);
            (imageKitService.deleteImageByUrl as jest.Mock).mockResolvedValue(undefined);

            // Mock database update
            // We need to mock the getDb call. Since it's private, we can't easily mock it without complex setup.
            // However, we can mock the `getDb` return value if we can access it or if we mock the supabase client.
            // For this test, let's just assume getDb works or try to mock the private method via any cast
            const mockDb = {
                from: jest.fn().mockReturnThis(),
                update: jest.fn().mockReturnThis(),
                eq: jest.fn().mockReturnThis(),
                select: jest.fn().mockReturnThis(),
                single: jest.fn().mockResolvedValue({ data: { avatar: mockNewUrl }, error: null }),
                insert: jest.fn().mockReturnThis()
            };
            (userProfileService as unknown).getDb = jest.fn().mockReturnValue(mockDb);


            // Execute
            const result = await userProfileService.updateAvatar(mockUserId, mockBuffer, mockFileName);

            // Verify
            expect(userProfileService.getOrCreateProfile).toHaveBeenCalledWith(mockUserId);
            expect(imageKitService.deleteImageByUrl).toHaveBeenCalledWith(mockOldAvtar);

            expect(sharp).toHaveBeenCalledWith(mockBuffer);
            expect(mockSharpInstance.resize).toHaveBeenCalledWith(500, 500, { fit: 'cover' });
            expect(mockSharpInstance.webp).toHaveBeenCalledWith({ quality: 80 });

            expect(imageKitService.uploadImage).toHaveBeenCalledWith(mockOptimizedBuffer, 'test.webp', '/user_avatars');

            expect(mockDb.from).toHaveBeenCalledWith('user_profiles');
            expect(mockDb.update).toHaveBeenCalledWith(expect.objectContaining({
                avatar: mockNewUrl
            }));

            expect(posthogService.track).toHaveBeenCalledWith('user_avatar_updated', { userId: mockUserId });
            expect(result).toBe(mockNewUrl);
        });
    });
});
