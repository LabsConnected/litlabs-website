import { setTimeout, Promise } from 'timers';

function retry<T>(fn: () => Promise<T>, maxAttempts: number = 3, initialDelay: number = 1000) {
  let attempt = 0;
  const delay = (attempt: number) => initialDelay * Math.pow(2, attempt);

  return async function retryFn() {
    try {
      const result = await fn();
      return result;
    } catch (error) {
      if (attempt >= maxAttempts) {
        throw error;
      }
      console.log(`Attempt ${attempt + 1} failed, retrying...`);
      await setTimeout(delay(attempt), 0);
      attempt++;
      return retryFn();
    }
  };
}

// Example usage:
const fetchData = async () => {
  const data = await retry(async () => {
    // Simulate an API call with delay
    return new Promise((resolve) => {
      setTimeout(() => resolve('Data fetched!'), 2000);
    });
  }, 3, 1000);
  console.log('Data:', data);
};

// Call the function
fetchData();