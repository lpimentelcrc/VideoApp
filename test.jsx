import React, { useState, useEffect, useCallback, useRef } from 'react';
import { initializeApp } from 'firebase/app';
import { getAuth, signInAnonymously, signInWithCustomToken, onAuthStateChanged } from 'firebase/auth';
import { getFirestore, doc, getDoc, setDoc, onSnapshot, collection, query, orderBy, getDocs, deleteDoc } from 'firebase/firestore';

// --- Utility Functions ---

// Simple UUID generator (since we cannot import the uuid library)
const generateId = () => crypto.randomUUID();

// Extracts YouTube video ID from various URLs
const getYouTubeVideoId = (url) => {
  const regExp = /^.*(youtu\.be\/|v\/|u\/\w\/|embed\/|watch\?v=|\&v=)([^#\&\?]*).*/;
  const match = url.match(regExp);
  return (match && match[2].length === 11) ? match[2] : null;
};

// --- Firebase Configuration and Initialization ---

// Global variables provided by the Canvas environment
const appId = typeof __app_id !== 'undefined' ? __app_id : 'default-app-id';
const firebaseConfig = typeof __firebase_config !== 'undefined' ? JSON.parse(__firebase_config) : {};
const initialAuthToken = typeof __initial_auth_token !== 'undefined' ? __initial_auth_token : null;

// The main application component
const App = () => {
  // --- State Management ---
  const [db, setDb] = useState(null);
  const [auth, setAuth] = useState(null);
  const [userId, setUserId] = useState(null);
  const [page, setPage] = useState('library'); // 'library', 'queue', 'player'

  // Data States
  const [library, setLibrary] = useState([]); // Master video list
  const [queue, setQueue] = useState([]);     // Currently assembled lesson queue
  const [currentQueueId, setCurrentQueueId] = useState('default'); // ID for the current queue (for persistence)
  const [isDataLoading, setIsDataLoading] = useState(true);
  const [error, setError] = useState(null);

  // Modals/Forms
  const [isLibraryFormOpen, setIsLibraryFormOpen] = useState(false);
  const [editingVideo, setEditingVideo] = useState(null); // Used for editing library items
  const [filterCategory, setFilterCategory] = useState('All');
  const [sortField, setSortField] = useState('name'); // 'name' or 'category'

  // --- Firebase and Auth Effects ---

  // 1. Initialize Firebase and Authentication
  useEffect(() => {
    try {
      const app = initializeApp(firebaseConfig);
      const firestore = getFirestore(app);
      const firebaseAuth = getAuth(app);

      setDb(firestore);
      setAuth(firebaseAuth);

      // Sign in or use custom token
      const attemptAuth = async () => {
        if (initialAuthToken) {
          await signInWithCustomToken(firebaseAuth, initialAuthToken);
        } else {
          await signInAnonymously(firebaseAuth);
        }
      };

      attemptAuth().catch(e => {
        console.error("Authentication error:", e);
        setError("Failed to initialize authentication.");
      });

      // Listen for auth state changes to get the userId
      const unsubscribe = onAuthStateChanged(firebaseAuth, (user) => {
        if (user) {
          setUserId(user.uid);
          console.log("Authenticated as:", user.uid);
        } else {
          setUserId(null);
          setIsDataLoading(false);
        }
      });

      return () => unsubscribe();
    } catch (e) {
      console.error("Firebase initialization failed:", e);
      setError("Failed to initialize Firebase services.");
    }
  }, []);

  // 2. Data Fetching (runs when userId is available)
  useEffect(() => {
    if (!db || !userId) return;

    // Helper to fetch data and set up snapshot listener
    const fetchData = (collectionName, setStateFn) => {
      const collectionPath = `/artifacts/${appId}/users/${userId}/${collectionName}`;
      const q = collection(db, collectionPath);

      const unsubscribe = onSnapshot(q, (snapshot) => {
        const dataList = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        setStateFn(dataList);
        setIsDataLoading(false);
      }, (e) => {
        console.error(`Error fetching ${collectionName}:`, e);
        setError(`Failed to fetch ${collectionName} data.`);
      });

      return unsubscribe;
    };

    const unsubscribeLibrary = fetchData('videos', setLibrary);
    // Fetch the queue only once initially; future updates are handled by the queue editor logic
    // We'll use a single document to store the current queue array for simplicity.
    const queueDocPath = `/artifacts/${appId}/users/${userId}/queue/${currentQueueId}`;
    const unsubscribeQueue = onSnapshot(doc(db, queueDocPath), (docSnapshot) => {
      if (docSnapshot.exists()) {
        const data = docSnapshot.data();
        setQueue(data.items || []);
      } else {
        setQueue([]);
      }
    }, (e) => {
      console.error('Error fetching queue:', e);
      setError('Failed to fetch queue data.');
    });


    return () => {
      unsubscribeLibrary();
      unsubscribeQueue();
    };
  }, [db, userId, currentQueueId]);

  // --- Data Handlers ---

  // Saves a new video or updates an existing one in the library
  const handleSaveVideo = async (videoData, isNew) => {
    if (!db || !userId) return;
    const { id, ...data } = videoData;

    try {
      const libraryRef = collection(db, `/artifacts/${appId}/users/${userId}/videos`);
      if (isNew) {
        // Add new document
        await setDoc(doc(libraryRef, generateId()), data);
      } else {
        // Update existing document
        await setDoc(doc(libraryRef, id), data);
      }
      setIsLibraryFormOpen(false);
      setEditingVideo(null);
    } catch (e) {
      console.error("Error saving video:", e);
      setError("Failed to save video to library.");
    }
  };

  // Deletes a video from the library and removes all instances from the queue
  const handleDeleteVideo = async (videoId) => {
    if (!db || !userId) return;

    // 1. Delete from library
    try {
      const docRef = doc(db, `/artifacts/${appId}/users/${userId}/videos`, videoId);
      await deleteDoc(docRef);
    } catch (e) {
      console.error("Error deleting video from library:", e);
      setError("Failed to delete video from library.");
    }

    // 2. Remove all instances from queue (optional, but good cleanup)
    const newQueue = queue.filter(item => item.libraryId !== videoId);
    await updateQueueInDb(newQueue);
  }

  // Updates the queue in Firestore
  const updateQueueInDb = async (newQueue) => {
    if (!db || !userId) return;
    try {
      const queueDocRef = doc(db, `/artifacts/${appId}/users/${userId}/queue/${currentQueueId}`);
      await setDoc(queueDocRef, { items: newQueue });
      setQueue(newQueue); // Optimistic update (though onSnapshot will correct if needed)
    } catch (e) {
      console.error("Error updating queue:", e);
      setError("Failed to save queue state.");
    }
  };

  // Adds a video from the library to the queue
  const handleAddToQueue = (video) => {
    const newQueueItem = {
      id: generateId(),
      libraryId: video.id,
      name: video.name,
      youtubeLink: video.youtubeLink,
      stepTitle: video.defaultStepTitle,
      stepText: video.defaultStepText,
      optionalImage: video.defaultOptionalImage,
    };
    const newQueue = [...queue, newQueueItem];
    updateQueueInDb(newQueue);
  };

  // --- Filtered and Sorted Library Logic ---
  const sortedLibrary = [...library].sort((a, b) => {
    if (sortField === 'name') {
      return a.name.localeCompare(b.name);
    } else if (sortField === 'category') {
      return a.category.localeCompare(b.category);
    }
    return 0;
  });

  const filteredLibrary = sortedLibrary.filter(video => {
    return filterCategory === 'All' || video.category === filterCategory;
  });

  const uniqueCategories = ['All', ...new Set(library.map(v => v.category))].filter(c => c);

  // --- Components ---

  // ----------------------------------------------------------------------
  // 1. Library Management Component (Page: 'library')
  // ----------------------------------------------------------------------
  const VideoLibrary = () => {
    const [draggedVideo, setDraggedVideo] = useState(null);

    // Drag handlers
    const handleDragStart = (e, video) => {
      setDraggedVideo(video);
      e.dataTransfer.setData("videoId", video.id);
    };

    const handleDragEnd = () => {
      setDraggedVideo(null);
    };

    // Drop handler for the queue area (in App component)
    const handleDropOnQueue = (e) => {
      e.preventDefault();
      const videoId = e.dataTransfer.getData("videoId");
      const video = library.find(v => v.id === videoId);
      if (video) {
        handleAddToQueue(video);
      }
    };

    const categories = ['All', ...new Set(library.map(v => v.category))];

    return (
      <div className="flex flex-col h-full">
        <div className="flex justify-between items-center p-4 bg-white border-b sticky top-0 z-10 shadow-sm">
          <h1 className="text-2xl font-bold text-indigo-700">Video Library</h1>
          <div className="flex items-center space-x-4">
            {/* Category Filter */}
            <select
              value={filterCategory}
              onChange={(e) => setFilterCategory(e.target.value)}
              className="p-2 border rounded-lg shadow-sm focus:ring-indigo-500 focus:border-indigo-500 transition duration-150 ease-in-out"
            >
              {categories.map(cat => (
                <option key={cat} value={cat}>{cat}</option>
              ))}
            </select>

            {/* Sort Dropdown */}
            <select
              value={sortField}
              onChange={(e) => setSortField(e.target.value)}
              className="p-2 border rounded-lg shadow-sm focus:ring-indigo-500 focus:border-indigo-500 transition duration-150 ease-in-out"
            >
              <option value="name">Sort by Name</option>
              <option value="category">Sort by Category</option>
            </select>

            {/* Add New Video Button */}
            <button
              onClick={() => { setEditingVideo(null); setIsLibraryFormOpen(true); }}
              className="px-4 py-2 bg-indigo-600 text-white font-semibold rounded-lg shadow-md hover:bg-indigo-700 transition duration-150 ease-in-out"
            >
              + Add New Video
            </button>
          </div>
        </div>

        {/* Library & Queue Drop Zone Container */}
        <div className="flex-grow overflow-hidden p-4 grid lg:grid-cols-3 gap-4">
          {/* Video Library List */}
          <div className="lg:col-span-2 overflow-y-auto pr-2 space-y-4">
            {filteredLibrary.length === 0 ? (
              <p className="text-center text-gray-500 mt-10">No videos found. Add a new one to get started!</p>
            ) : (
              filteredLibrary.map(video => (
                <div
                  key={video.id}
                  draggable="true"
                  onDragStart={(e) => handleDragStart(e, video)}
                  onDragEnd={handleDragEnd}
                  onClick={() => handleAddToQueue(video)} // Also add on click
                  className={`flex items-center bg-white p-3 border border-gray-200 rounded-xl shadow-lg cursor-pointer transition duration-200 ease-in-out hover:shadow-xl hover:ring-2 hover:ring-indigo-500 ${draggedVideo?.id === video.id ? 'opacity-50 border-dashed ring-4 ring-indigo-300' : ''}`}
                >
                  <img
                    src={video.coverImage || `https://placehold.co/120x80/6366f1/ffffff?text=${video.name.split(' ').slice(0, 2).join('+')}`}
                    alt={`${video.name} cover`}
                    className="w-24 h-16 object-cover rounded-lg mr-4 flex-shrink-0"
                    onError={(e) => { e.target.onerror = null; e.target.src = `https://placehold.co/120x80/6366f1/ffffff?text=Video`; }}
                  />
                  <div className="flex-grow min-w-0">
                    <h3 className="text-lg font-semibold truncate text-gray-800">{video.name}</h3>
                    <p className="text-sm text-indigo-500 font-medium">{video.category}</p>
                    <p className="text-xs text-gray-500 truncate mt-1">{video.defaultStepTitle}</p>
                  </div>
                  <div className="flex space-x-2 flex-shrink-0 ml-4">
                    <button
                      onClick={(e) => { e.stopPropagation(); setEditingVideo(video); setIsLibraryFormOpen(true); }}
                      className="p-2 text-indigo-600 rounded-full hover:bg-indigo-100 transition"
                      aria-label="Edit Video"
                    >
                      <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor"><path d="M13.586 3.586a2 2 0 112.828 2.828l-.793.793-2.828-2.828.793-.793zm-3.32 3.32a1 1 0 011.414 0l.774.774-.297.297c-.156.156-.298.324-.424.502l-1.353 1.353c-.14.14-.336.22-.534.22H3.5A1.5 1.5 0 012 11.5v4A1.5 1.5 0 013.5 17h13A1.5 1.5 0 0118 15.5v-4c0-.198-.08-.394-.22-.534l-1.353-1.353c-.126-.178-.268-.346-.424-.502l-.297-.297.774-.774z" /></svg>
                    </button>
                    <button
                      onClick={(e) => { e.stopPropagation(); if (window.confirm("Are you sure you want to permanently delete this video?")) handleDeleteVideo(video.id); }}
                      className="p-2 text-red-600 rounded-full hover:bg-red-100 transition"
                      aria-label="Delete Video"
                    >
                      <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor"><path fillRule="evenodd" d="M9 2a1 1 0 00-.894.553L7.382 4H4a1 1 0 000 2v10a2 2 0 002 2h8a2 2 0 002-2V6a1 1 0 100-2h-3.382l-.724-1.447A1 1 0 0011 2H9zM7 8a1 1 0 012 0v6a1 1 0 11-2 0V8zm4 0a1 1 0 10-2 0v6a1 1 0 102 0V8z" clipRule="evenodd" /></svg>
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>

          {/* Queue Drop Zone / Preview */}
          <div
            className="lg:col-span-1 bg-indigo-50 p-4 border-4 border-dashed border-indigo-200 rounded-xl flex flex-col h-full"
            onDragOver={(e) => e.preventDefault()}
            onDrop={handleDropOnQueue}
          >
            <h2 className="text-xl font-bold text-indigo-700 mb-4">Lesson Queue ({queue.length})</h2>
            <p className="text-sm text-gray-500 mb-4">Drag videos here or click them to add to the lesson. Click the "Queue" tab to reorder and edit steps.</p>

            <div className="space-y-2 flex-grow overflow-y-auto">
              {queue.slice(0, 5).map((item, index) => (
                <div key={item.id} className="bg-white p-2 rounded-lg shadow-sm border border-indigo-100 flex items-center">
                  <span className="font-semibold text-indigo-600 mr-2">{index + 1}.</span>
                  <p className="truncate text-sm">{item.name}</p>
                </div>
              ))}
              {queue.length > 5 && (
                <p className="text-center text-sm text-gray-400">...and {queue.length - 5} more items.</p>
              )}
            </div>

            <button
              onClick={() => setPage('queue')}
              disabled={queue.length === 0}
              className={`mt-4 w-full py-2 font-semibold rounded-lg transition duration-150 ${queue.length > 0 ? 'bg-green-600 text-white hover:bg-green-700 shadow-lg' : 'bg-gray-400 text-gray-700 cursor-not-allowed'}`}
            >
              Go to Queue Editor
            </button>
          </div>
        </div>
      </div>
    );
  };

  // ----------------------------------------------------------------------
  // 2. Queue Management Component (Page: 'queue')
  // ----------------------------------------------------------------------
  const VideoQueue = () => {
    const [editingQueueItem, setEditingQueueItem] = useState(null);
    const [draggedIndex, setDraggedIndex] = useState(null);

    // --- Drag and Drop Handlers (Custom implementation) ---
    const handleDragStart = (e, index) => {
      setDraggedIndex(index);
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", index);
      e.currentTarget.classList.add('opacity-50', 'ring-4', 'ring-indigo-300', 'border-dashed');
    };

    const handleDragOver = (e) => {
      e.preventDefault(); // Necessary to allow dropping
      e.dataTransfer.dropEffect = "move";
    };

    const handleDragEnter = (e, targetIndex) => {
      e.preventDefault();
      // Simple visual feedback: only highlight if moving to a new position
      if (draggedIndex !== null && draggedIndex !== targetIndex) {
        e.currentTarget.classList.add('border-indigo-500', 'border-4');
      }
    };

    const handleDragLeave = (e) => {
      e.currentTarget.classList.remove('border-indigo-500', 'border-4');
    };

    const handleDrop = (e, droppedIndex) => {
      e.preventDefault();
      e.currentTarget.classList.remove('border-indigo-500', 'border-4');

      const newQueue = [...queue];
      const [movedItem] = newQueue.splice(draggedIndex, 1);
      newQueue.splice(droppedIndex, 0, movedItem);

      updateQueueInDb(newQueue);
      setDraggedIndex(null);
    };

    const handleDragEnd = (e) => {
      setDraggedIndex(null);
      e.currentTarget.classList.remove('opacity-50', 'ring-4', 'ring-indigo-300', 'border-dashed');
    };

    // Remove item from queue
    const handleRemoveFromQueue = (index) => {
      const newQueue = queue.filter((_, i) => i !== index);
      updateQueueInDb(newQueue);
    };

    // Save edited queue item instance
    const handleSaveQueueItem = (updatedItem) => {
      const newQueue = queue.map(item =>
        item.id === updatedItem.id ? updatedItem : item
      );
      updateQueueInDb(newQueue);
      setEditingQueueItem(null);
    };

    return (
      <div className="p-6 h-full flex flex-col">
        <h1 className="text-3xl font-extrabold text-indigo-800 mb-6 border-b pb-3">Lesson Queue Editor</h1>
        <p className="text-gray-600 mb-4">Drag and drop items to reorder your lesson sequence. Click 'Edit Step' to customize the instructions for this specific instance.</p>

        <div className="flex-grow overflow-y-auto space-y-3">
          {queue.length === 0 ? (
            <div className="text-center p-10 border-4 border-dashed border-gray-200 rounded-xl text-gray-500">
              <p className="text-xl font-semibold">The Queue is Empty</p>
              <p>Go back to the Library to select videos for your lesson.</p>
            </div>
          ) : (
            queue.map((item, index) => (
              <div
                key={item.id}
                draggable="true"
                onDragStart={(e) => handleDragStart(e, index)}
                onDragOver={handleDragOver}
                onDragEnter={(e) => handleDragEnter(e, index)}
                onDragLeave={handleDragLeave}
                onDrop={(e) => handleDrop(e, index)}
                onDragEnd={handleDragEnd}
                className="bg-white p-4 border border-gray-200 rounded-xl shadow-md flex items-center justify-between cursor-move hover:shadow-lg transition duration-200"
              >
                <div className="flex items-center min-w-0">
                  <div className="w-8 h-8 flex items-center justify-center bg-indigo-600 text-white rounded-full font-bold text-lg mr-4 flex-shrink-0">
                    {index + 1}
                  </div>
                  <div className="min-w-0">
                    <h3 className="text-lg font-semibold truncate text-gray-800">{item.name}</h3>
                    <p className="text-sm text-indigo-500 truncate">{item.stepTitle}</p>
                  </div>
                </div>
                <div className="flex space-x-3 flex-shrink-0">
                  <button
                    onClick={() => setEditingQueueItem(item)}
                    className="px-3 py-1 text-sm bg-yellow-500 text-white rounded-lg hover:bg-yellow-600 transition shadow"
                  >
                    Edit Step
                  </button>
                  <button
                    onClick={() => handleRemoveFromQueue(index)}
                    className="p-1 text-red-600 rounded-full hover:bg-red-100 transition"
                    aria-label="Remove from Queue"
                  >
                    <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor"><path fillRule="evenodd" d="M9 2a1 1 0 00-.894.553L7.382 4H4a1 1 0 000 2v10a2 2 0 002 2h8a2 2 0 002-2V6a1 1 0 100-2h-3.382l-.724-1.447A1 1 0 0011 2H9zM7 8a1 1 0 012 0v6a1 1 0 11-2 0V8zm4 0a1 1 0 10-2 0v6a1 1 0 102 0V8z" clipRule="evenodd" /></svg>
                  </button>
                </div>
              </div>
            ))
          )}
        </div>

        <button
          onClick={() => setPage('player')}
          disabled={queue.length === 0}
          className={`mt-6 w-full py-3 text-xl font-bold rounded-xl transition duration-150 ${queue.length > 0 ? 'bg-green-600 text-white hover:bg-green-700 shadow-xl' : 'bg-gray-400 text-gray-700 cursor-not-allowed'}`}
        >
          Start Lesson ({queue.length} Steps)
        </button>

        {editingQueueItem && (
          <QueueItemEditModal
            item={editingQueueItem}
            onClose={() => setEditingQueueItem(null)}
            onSave={handleSaveQueueItem}
          />
        )}
      </div>
    );
  };

  // ----------------------------------------------------------------------
  // 3. Player Component (Page: 'player')
  // ----------------------------------------------------------------------
  const VideoPlayer = () => {
    const [currentStepIndex, setCurrentStepIndex] = useState(0);
    const [canProceed, setCanProceed] = useState(false);
    const currentStep = queue[currentStepIndex];

    const handleNext = () => {
      if (currentStepIndex < queue.length - 1) {
        setCurrentStepIndex(prev => prev + 1);
        setCanProceed(false); // Reset for the next video
      } else {
        // End of Queue
        alert("Lesson complete! Returning to Library.");
        setPage('library');
      }
    };

    if (!currentStep) {
      return (
        <div className="p-10 text-center text-red-500">
          Error: No steps in the queue. Returning to Library.
          <button onClick={() => setPage('library')} className="mt-4 px-4 py-2 bg-red-500 text-white rounded-lg">Go to Library</button>
        </div>
      );
    }

    const nextSteps = queue.slice(currentStepIndex + 1, currentStepIndex + 4);

    return (
      <div className="flex flex-col h-full bg-gray-100">
        {/* Main Player Area */}
        <div className="flex-grow grid md:grid-cols-2 gap-4 p-6 overflow-hidden">
          {/* Left Side: Step Content and Controls */}
          <div className="flex flex-col justify-between p-6 bg-white rounded-xl shadow-2xl">
            <div>
              <p className="text-sm font-semibold text-indigo-600">Step {currentStepIndex + 1} of {queue.length}</p>
              <h1 className="text-4xl font-extrabold text-gray-800 mt-2 mb-4">{currentStep.stepTitle}</h1>
              <p className="text-xl text-gray-600 whitespace-pre-wrap mb-6">{currentStep.stepText}</p>

              {currentStep.optionalImage && (
                <img
                  src={currentStep.optionalImage}
                  alt="Step visual aid"
                  className="w-full max-h-64 object-contain rounded-lg shadow-md mb-6"
                  onError={(e) => { e.target.onerror = null; e.target.src = 'https://placehold.co/400x200/cccccc/000000?text=Image+Unavailable'; }}
                />
              )}
            </div>

            <button
              onClick={handleNext}
              disabled={!canProceed}
              className={`w-full py-4 text-2xl font-bold rounded-xl shadow-lg transition duration-300 transform ${
                canProceed ? 'bg-green-600 text-white hover:bg-green-700 active:scale-95' : 'bg-gray-400 text-gray-700 cursor-not-allowed'
              }`}
            >
              {currentStepIndex === queue.length - 1 ? 'Finish Lesson' : 'Next Step'}
            </button>
          </div>

          {/* Right Side: YouTube Video */}
          <div className="bg-gray-900 rounded-xl shadow-2xl overflow-hidden relative">
            <YouTubePlayer
              videoId={getYouTubeVideoId(currentStep.youtubeLink)}
              onPlayedOnce={() => setCanProceed(true)}
              key={currentStep.id} // Re-render player when step changes
            />
          </div>
        </div>

        {/* Bottom: Queue Preview */}
        <div className="bg-indigo-700 text-white p-3 shadow-inner mt-auto flex-shrink-0">
          <h3 className="text-base font-semibold mb-1">Up Next:</h3>
          {nextSteps.length > 0 ? (
            <div className="flex space-x-4 overflow-x-auto pb-1">
              {nextSteps.map((item, index) => (
                <div key={item.id} className="flex-shrink-0 border-r border-indigo-500 pr-4">
                  <p className="text-sm font-medium">{currentStepIndex + 2 + index}. {item.name}</p>
                  <p className="text-xs text-indigo-200 truncate max-w-40">{item.stepTitle}</p>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-sm text-indigo-300">This is the final step!</p>
          )}
        </div>
      </div>
    );
  };

  // ----------------------------------------------------------------------
  // 4. Utility Components (Modals and YouTube Player)
  // ----------------------------------------------------------------------

  // Modal for adding/editing permanent library videos
  const LibraryVideoFormModal = ({ video, onClose, onSave }) => {
    const isNew = !video;
    const [formData, setFormData] = useState(video || {
      id: generateId(),
      name: '',
      category: '',
      youtubeLink: '',
      coverImage: '',
      defaultStepTitle: '',
      defaultStepText: '',
      defaultOptionalImage: '',
    });

    const handleChange = (e) => {
      const { name, value } = e.target;
      setFormData(prev => ({ ...prev, [name]: value }));
    };

    const handleSubmit = (e) => {
      e.preventDefault();
      // Basic validation
      if (!formData.name || !formData.category || !getYouTubeVideoId(formData.youtubeLink)) {
        alert("Please provide a name, category, and a valid YouTube Link.");
        return;
      }
      onSave(formData, isNew);
    };

    return (
      <div className="fixed inset-0 bg-gray-900 bg-opacity-75 z-50 flex items-center justify-center p-4" onClick={onClose}>
        <div className="bg-white rounded-xl shadow-2xl p-6 w-full max-w-2xl" onClick={e => e.stopPropagation()}>
          <h2 className="text-2xl font-bold text-indigo-700 mb-4 border-b pb-2">{isNew ? 'Add New Video' : 'Edit Library Video'}</h2>
          <form onSubmit={handleSubmit} className="space-y-4">
            <input type="hidden" name="id" value={formData.id} />
            {/* Input fields */}
            {['name', 'category', 'youtubeLink', 'coverImage'].map(field => (
              <label key={field} className="block">
                <span className="text-sm font-medium text-gray-700 capitalize">{field.replace(/([A-Z])/g, ' $1')}: {field === 'youtubeLink' && <span className="text-red-500">*</span>}</span>
                <input
                  type="text"
                  name={field}
                  value={formData[field]}
                  onChange={handleChange}
                  placeholder={`Enter ${field}`}
                  className="mt-1 block w-full border border-gray-300 rounded-lg shadow-sm p-2 focus:ring-indigo-500 focus:border-indigo-500"
                  required={field === 'youtubeLink' || field === 'name' || field === 'category'}
                />
                {field === 'youtubeLink' && formData.youtubeLink && !getYouTubeVideoId(formData.youtubeLink) && (
                  <p className="text-xs text-red-500 mt-1">Invalid YouTube URL.</p>
                )}
              </label>
            ))}

            <h3 className="text-lg font-semibold mt-6 text-gray-700">Default Lesson Step Details</h3>
            <label className="block">
              <span className="text-sm font-medium text-gray-700">Default Step Title:</span>
              <input type="text" name="defaultStepTitle" value={formData.defaultStepTitle} onChange={handleChange} className="mt-1 block w-full border rounded-lg shadow-sm p-2" />
            </label>
            <label className="block">
              <span className="text-sm font-medium text-gray-700">Default Step Text:</span>
              <textarea name="defaultStepText" value={formData.defaultStepText} onChange={handleChange} rows="3" className="mt-1 block w-full border rounded-lg shadow-sm p-2"></textarea>
            </label>
            <label className="block">
              <span className="text-sm font-medium text-gray-700">Default Optional Image URL (for play page):</span>
              <input type="text" name="defaultOptionalImage" value={formData.defaultOptionalImage} onChange={handleChange} className="mt-1 block w-full border rounded-lg shadow-sm p-2" />
            </label>

            <div className="flex justify-end space-x-3 pt-4">
              <button type="button" onClick={onClose} className="px-4 py-2 bg-gray-200 text-gray-700 rounded-lg hover:bg-gray-300 transition">Cancel</button>
              <button type="submit" className="px-4 py-2 bg-indigo-600 text-white rounded-lg font-semibold hover:bg-indigo-700 transition">Save Video</button>
            </div>
          </form>
        </div>
      </div>
    );
  };

  // Modal for editing an individual queue item's step details
  const QueueItemEditModal = ({ item, onClose, onSave }) => {
    const [formData, setFormData] = useState(item);

    const handleChange = (e) => {
      const { name, value } = e.target;
      setFormData(prev => ({ ...prev, [name]: value }));
    };

    const handleSubmit = (e) => {
      e.preventDefault();
      onSave(formData);
    };

    return (
      <div className="fixed inset-0 bg-gray-900 bg-opacity-75 z-50 flex items-center justify-center p-4" onClick={onClose}>
        <div className="bg-white rounded-xl shadow-2xl p-6 w-full max-w-xl" onClick={e => e.stopPropagation()}>
          <h2 className="text-2xl font-bold text-yellow-700 mb-4 border-b pb-2">Edit Step: {item.name}</h2>
          <form onSubmit={handleSubmit} className="space-y-4">
            <label className="block">
              <span className="text-sm font-medium text-gray-700">Step Title:</span>
              <input
                type="text"
                name="stepTitle"
                value={formData.stepTitle}
                onChange={handleChange}
                className="mt-1 block w-full border rounded-lg shadow-sm p-2"
              />
            </label>
            <label className="block">
              <span className="text-sm font-medium text-gray-700">Step Text:</span>
              <textarea
                name="stepText"
                value={formData.stepText}
                onChange={handleChange}
                rows="4"
                className="mt-1 block w-full border rounded-lg shadow-sm p-2"
              ></textarea>
            </label>
            <label className="block">
              <span className="text-sm font-medium text-gray-700">Optional Image URL:</span>
              <input
                type="text"
                name="optionalImage"
                value={formData.optionalImage}
                onChange={handleChange}
                className="mt-1 block w-full border rounded-lg shadow-sm p-2"
              />
            </label>

            <div className="flex justify-end space-x-3 pt-4">
              <button type="button" onClick={onClose} className="px-4 py-2 bg-gray-200 text-gray-700 rounded-lg hover:bg-gray-300 transition">Cancel</button>
              <button type="submit" className="px-4 py-2 bg-yellow-600 text-white rounded-lg font-semibold hover:bg-yellow-700 transition">Save Step Edits</button>
            </div>
          </form>
        </div>
      </div>
    );
  };


  // YouTube IFrame Player Wrapper Component
  const YouTubePlayer = ({ videoId, onPlayedOnce }) => {
    const playerRef = useRef(null);
    const [player, setPlayer] = useState(null);
    const hasPlayedOnceRef = useRef(false);

    // Function to create the player
    const createPlayer = useCallback(() => {
      if (window.YT && playerRef.current && videoId) {
        // Destroy existing player if it exists
        if (player) player.destroy();

        const newPlayer = new window.YT.Player(playerRef.current, {
          videoId: videoId,
          playerVars: {
            'autoplay': 1,      // Autoplay
            'controls': 1,      // Show controls
            'rel': 0,           // Disable related videos
            'modestbranding': 1, // Minimal YouTube logo
            'disablekb': 1      // Disable keyboard controls
          },
          events: {
            'onReady': (e) => {
              e.target.playVideo();
            },
            'onStateChange': (e) => {
              // State 0: Ended
              if (e.data === window.YT.PlayerState.ENDED) {
                // Loop the video
                e.target.seekTo(0);
                e.target.playVideo();

                // Check if played once to enable 'Next'
                if (!hasPlayedOnceRef.current) {
                  hasPlayedOnceRef.current = true;
                  onPlayedOnce();
                }
              }
              // State 1: Playing
              if (e.data === window.YT.PlayerState.PLAYING) {
                // In case autoplay was blocked, try to unblock or ensure playing
                if (!hasPlayedOnceRef.current) {
                  // Ensure onPlayedOnce is called quickly if video starts playing
                  // This is a safety mechanism for fast, short videos.
                  setTimeout(() => {
                    if (!hasPlayedOnceRef.current) {
                      hasPlayedOnceRef.current = true;
                      onPlayedOnce();
                    }
                  }, 1000);
                }
              }
            }
          }
        });
        setPlayer(newPlayer);
      }
    }, [videoId, onPlayedOnce, player]);

    // Effect to load YouTube IFrame API script
    useEffect(() => {
      // Load the script only once
      if (!window.YT) {
        const tag = document.createElement('script');
        tag.src = "https://www.youtube.com/iframe_api";
        const firstScriptTag = document.getElementsByTagName('script')[0];
        firstScriptTag.parentNode.insertBefore(tag, firstScriptTag);

        window.onYouTubeIframeAPIReady = createPlayer;
      } else {
        createPlayer();
      }

      // Cleanup function
      return () => {
        if (player) {
          player.destroy();
        }
      };
    }, [createPlayer, player]); // Re-run effect if createPlayer or player changes

    return (
      <div className="w-full h-full">
        {/* The div where the YouTube player will be injected */}
        <div ref={playerRef} id="youtube-player" className="w-full h-full">
          {!videoId && <div className="p-4 text-white text-center">Invalid YouTube URL or ID for this step.</div>}
        </div>
      </div>
    );
  };


  // --- Main App Rendering ---
  const renderPage = () => {
    if (isDataLoading) {
      return (
        <div className="flex justify-center items-center h-full text-xl text-indigo-600">
          Loading Application Data...
        </div>
      );
    }
    if (error) {
      return (
        <div className="flex justify-center items-center h-full text-xl text-red-600 p-8 text-center">
          <p>Error: {error}</p>
          <p className="text-sm text-gray-500 mt-2">Check console for details and ensure you are logged in correctly.</p>
        </div>
      );
    }

    switch (page) {
      case 'library':
        return <VideoLibrary />;
      case 'queue':
        return <VideoQueue />;
      case 'player':
        return <VideoPlayer />;
      default:
        return <VideoLibrary />;
    }
  };

  return (
    <div className="h-screen flex flex-col font-sans bg-gray-50">
      {/* Global Navigation Bar */}
      <nav className="bg-indigo-800 text-white shadow-lg flex-shrink-0">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex items-center justify-between h-16">
            <h1 className="text-2xl font-extrabold tracking-tight">Lesson Builder</h1>
            <div className="flex items-center space-x-4">
              {['library', 'queue', 'player'].map(p => (
                <button
                  key={p}
                  onClick={() => setPage(p)}
                  disabled={p === 'player' && queue.length === 0}
                  className={`px-3 py-2 rounded-md text-sm font-medium transition duration-150 ${
                    page === p
                      ? 'bg-indigo-700 text-white shadow-inner'
                      : 'text-indigo-200 hover:bg-indigo-600 hover:text-white'
                  } ${p === 'player' && queue.length === 0 ? 'opacity-50 cursor-not-allowed' : ''}`}
                >
                  {p.charAt(0).toUpperCase() + p.slice(1)}
                </button>
              ))}
            </div>
          </div>
        </div>
      </nav>

      {/* Main Content Area */}
      <main className="flex-grow overflow-hidden">
        {renderPage()}
      </main>

      {/* Library Video Modal */}
      {isLibraryFormOpen && (
        <LibraryVideoFormModal
          video={editingVideo}
          onClose={() => setIsLibraryFormOpen(false)}
          onSave={handleSaveVideo}
        />
      )}

      {/* Footer / Status */}
      <footer className="bg-gray-200 p-2 text-xs text-gray-600 text-center flex-shrink-0">
        User ID: {userId || 'Authenticating...'} | App ID: {appId}
      </footer>
    </div>
  );
};

// Ensure the App is the default export
export default App;

// NOTE: This application uses the YouTube IFrame Player API to control video looping.
// The script is loaded dynamically within the component's useEffect hook.
// The application also uses Firebase Firestore for persistent data storage.
// Firestore data paths are:
// - Video Library: /artifacts/{appId}/users/{userId}/videos
// - Current Queue: /artifacts/{appId}/users/{userId}/queue/default
