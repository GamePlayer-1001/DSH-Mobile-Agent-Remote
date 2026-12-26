// T-231: count is only a safety cap; accepted images share the app's transport budget.
export const MAX_IMAGES_HARD = 100;
export const MAX_MESSAGE_IMAGE_BYTES = 40 * 1024 * 1024;

export function totalImageBytes(images) {
	return images.reduce((total, image) => total + image.data.length * 3 / 4, 0);
}
